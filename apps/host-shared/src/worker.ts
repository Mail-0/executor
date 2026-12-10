import type { KeyObject } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { makeCellApp, type CellApp } from "./cell-app";
import { openCellDb } from "./cell-db";
import { withCallerToken } from "./caller-token";
import { admitEpoch } from "./epoch";
import { bearerToken, verifyDispatchToken, type DispatchClaims } from "./token";

// ---------------------------------------------------------------------------
// Shared worker: one process, many tenants. Each request carries a platform
// signed {tenant, subject, epoch, exp}; the worker routes it to that tenant's
// cell (its own SQLite file + Executor app), opening the cell on first use and
// closing it after it has been idle. Mounting and leasing the disk under
// `cellsDir/<tenant>` (and writing its `CELL_MARKER`) is the platform's job,
// done ahead of time or asked of this worker for a tenant with no data yet
// (`CELL_CREATE_PATH`); the worker only refuses epochs older than the one the
// cell has already served.
// ---------------------------------------------------------------------------

export interface SharedWorkerOptions {
  readonly cellsDir: string;
  readonly publicKey: KeyObject;
  readonly credentialsUrl: string;
  readonly webBaseUrl: string;
  /** SQLite namespace of the cell schema. */
  readonly namespace?: string;
  readonly idleMs?: number;
  /**
   * Create a missing cell directory instead of answering 503. Off in
   * production, where a missing directory means the tenant's disk is not
   * mounted here and writing would land on the worker's local disk.
   */
  readonly createCells?: boolean;
  /**
   * Take exclusive write access to a cell directory before serving it (e.g. a
   * shared-disk delegation). `false` means another worker holds it: 503.
   */
  readonly claimCell?: (cellDir: string) => Promise<boolean>;
  /**
   * Give the access taken by `claimCell` back once the cell is closed. `false`
   * keeps the claim, so a later close or shutdown tries again.
   */
  readonly releaseCell?: (cellDir: string) => Promise<boolean>;
}

export interface SharedWorker {
  readonly handler: (request: Request) => Promise<Response>;
  /** Close idle cells now (the sweep timer calls this). */
  readonly sweep: () => Promise<void>;
  /** Close one tenant's cell once its in-flight requests finish. */
  readonly release: (tenant: string) => Promise<void>;
  readonly openCells: () => number;
  readonly dispose: () => Promise<void>;
}

interface Cell {
  readonly app: Promise<CellApp>;
  inFlight: number;
  lastUsed: number;
}

/**
 * `POST` with a tenant-level token (empty `subject`): the platform asks for an
 * empty cell for a tenant that has none. The worker creates the directory,
 * claims it, writes its `CELL_MARKER` and gives the claim back, so either
 * worker can serve it. `200` once the marker exists, which is also the answer
 * for a cell that already had one. A worker that can neither claim a directory
 * nor create cells answers `503`: it has no proof the disk is mounted.
 */
export const CELL_CREATE_PATH = "/api/cell/create";

const TENANT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Written by the platform onto the tenant's disk when it is provisioned. Its
 * presence proves the disk is mounted: a bare directory left behind by an
 * unmount is not enough.
 */
export const CELL_MARKER = ".executor-cell";

const text = (status: number, body: string) => new Response(body, { status });

export const makeSharedWorker = (options: SharedWorkerOptions): SharedWorker => {
  const namespace = options.namespace ?? "executor_local";
  const idleMs = options.idleMs ?? 10 * 60_000;
  const cells = new Map<string, Cell>();
  const held = new Map<string, Promise<boolean>>();
  const closing = new Set<Promise<void>>();

  const claim = (tenant: string): Promise<boolean> => {
    const claimCell = options.claimCell;
    if (!claimCell) return Promise.resolve(true);
    const existing = held.get(tenant);
    if (existing) return existing;
    const claimed = claimCell(join(options.cellsDir, tenant));
    held.set(tenant, claimed);
    claimed.then((ok) => {
      if (!ok && held.get(tenant) === claimed) held.delete(tenant);
    });
    return claimed;
  };

  const unclaim = async (tenant: string) => {
    const claimed = held.get(tenant);
    if (!claimed) return;
    held.delete(tenant);
    if (!(await claimed) || !options.releaseCell) return;
    const cellDir = join(options.cellsDir, tenant);
    if (await options.releaseCell(cellDir)) return;
    console.error(`[shared-worker] could not release ${cellDir}; keeping the claim`);
    if (!held.has(tenant)) held.set(tenant, claimed);
  };

  const open = (tenant: string): Cell => {
    const existing = cells.get(tenant);
    if (existing) return existing;
    const cellDir = join(options.cellsDir, tenant);
    const app = openCellDb(join(cellDir, "data.db"), namespace).then((db) => {
      const built = Promise.resolve().then(() =>
        makeCellApp({
          tenant,
          db,
          publicKey: options.publicKey,
          credentialsUrl: options.credentialsUrl,
          webBaseUrl: options.webBaseUrl,
        }),
      );
      // A cell that fails to build must not keep its database open; the next request retries.
      built.then(undefined, () => db.close());
      return built;
    });
    const cell: Cell = { app, inFlight: 0, lastUsed: Date.now() };
    cells.set(tenant, cell);
    app.then(
      () => undefined,
      () => {
        if (cells.get(tenant) !== cell) return;
        cells.delete(tenant);
        void unclaim(tenant);
      },
    );
    return cell;
  };

  const close = async (tenant: string, cell: Cell) => {
    if (cells.get(tenant) !== cell || cell.inFlight > 0) return;
    cells.delete(tenant);
    const closed = cell.app
      .then((app) => app.dispose())
      .then(async () => {
        if (!cells.has(tenant)) await unclaim(tenant);
      });
    closing.add(closed);
    await closed.finally(() => closing.delete(closed));
  };

  const createCell = async (claims: DispatchClaims): Promise<Response> => {
    if (claims.subject) return text(403, "only the tenant creates its cell");
    const tenant = claims.tenant;
    const cellDir = join(options.cellsDir, tenant);
    const marker = join(cellDir, CELL_MARKER);
    if (existsSync(marker)) return text(200, "created");
    // Only a claim proves the directory is on the shared disk.
    if (!options.claimCell && !options.createCells) return text(503, "cell not mounted");
    mkdirSync(cellDir, { recursive: true });
    if (!(await claim(tenant))) return text(503, "cell held by another worker");
    writeFileSync(marker, "");
    if (!cells.has(tenant)) await unclaim(tenant);
    // A claim that could not be given back has not been flushed to the disk either.
    return held.has(tenant) && !cells.has(tenant)
      ? text(503, "cell could not be released")
      : text(200, "created");
  };

  const handler = async (request: Request): Promise<Response> => {
    // Liveness for the load balancer: no tenant, no data.
    if (request.method === "GET" && new URL(request.url).pathname === "/api/health") {
      return text(200, "ok");
    }
    const token = bearerToken(request);
    const claims = token ? verifyDispatchToken(token, options.publicKey) : null;
    if (!token || !claims) return text(401, "unauthorized");
    if (!TENANT_ID.test(claims.tenant)) return text(400, "invalid tenant");
    if (new URL(request.url).pathname === CELL_CREATE_PATH) {
      return request.method === "POST" ? createCell(claims) : text(405, "method not allowed");
    }
    const cellDir = join(options.cellsDir, claims.tenant);
    if (!existsSync(join(cellDir, CELL_MARKER))) {
      if (!options.createCells) return text(503, "cell not mounted");
      mkdirSync(cellDir, { recursive: true });
      writeFileSync(join(cellDir, CELL_MARKER), "");
    }
    if (!(await claim(claims.tenant))) return text(503, "cell held by another worker");
    if (!admitEpoch(cellDir, claims.epoch)) {
      if (!cells.has(claims.tenant)) await unclaim(claims.tenant);
      return text(409, "stale route epoch");
    }
    const cell = open(claims.tenant);
    cell.inFlight += 1;
    cell.lastUsed = Date.now();
    return withCallerToken(token, async () => (await cell.app).handler(request)).finally(() => {
      cell.inFlight -= 1;
      cell.lastUsed = Date.now();
    });
  };

  const sweep = async () => {
    const cutoff = Date.now() - idleMs;
    await Promise.all(
      [...cells]
        .filter(([, cell]) => cell.lastUsed < cutoff)
        .map(([tenant, cell]) => close(tenant, cell)),
    );
  };

  const timer = setInterval(() => void sweep(), Math.max(1_000, Math.min(idleMs, 60_000)));
  timer.unref();

  return {
    handler,
    sweep,
    release: async (tenant) => {
      const cell = cells.get(tenant);
      if (cell) await close(tenant, cell);
    },
    openCells: () => cells.size,
    dispose: async () => {
      clearInterval(timer);
      await Promise.all([...cells].map(async ([, cell]) => (await cell.app).dispose()));
      cells.clear();
      // A cell closing on its own still has its database open; give its claim back after.
      await Promise.allSettled([...closing]);
      await Promise.all([...held.keys()].map(unclaim));
    },
  };
};

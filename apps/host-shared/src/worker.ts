import type { KeyObject } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { makeCellApp, type CellApp } from "./cell-app";
import { openCellDb } from "./cell-db";
import { withCallerToken } from "./caller-token";
import { admitEpoch, fenceEpoch, isNewerEpoch, isWritable } from "./epoch";
import {
  bearerToken,
  credentialsToken,
  DispatchReplayCache,
  verifyDispatchToken,
  type DispatchClaims,
  type DispatchOperation,
} from "./token";

// ---------------------------------------------------------------------------
// Shared worker: one process, many tenants. Each request carries a platform
// signed {tenant, subject, epoch, exp}; the worker routes it to that tenant's
// cell (its own SQLite file + Executor app), opening the cell on first use and
// closing it after it has been idle, or when the platform asks for the cell
// back (`CELL_RELEASE_PATH`). A `/mcp` session is closed by its owner's
// DELETE; the sweep also closes any session unused for `sessionIdleMs`, and a
// cell holds at most `maxSessionsPerCell`, so a client that never closes its
// sessions cannot keep them in memory while the cell stays busy. Mounting and leasing the disk under
// `cellsDir/<tenant>` (and writing its `CELL_MARKER`) is the platform's job,
// done ahead of time or asked of this worker for a tenant with no data yet
// (`CELL_CREATE_PATH`); the worker only refuses epochs older than the one the
// cell has already served.
// ---------------------------------------------------------------------------

interface DispatchTokenAccepted {
  readonly version: "v1" | "v2";
  readonly op: DispatchOperation;
  readonly counts: Readonly<Record<"v1" | "v2", number>>;
}

export interface SharedWorkerOptions {
  readonly cellsDir: string;
  readonly publicKey?: KeyObject;
  readonly publicKeys?: ReadonlyMap<string, KeyObject>;
  readonly workerId?: string;
  readonly allowLegacyTokens?: boolean;
  readonly onDispatchTokenAccepted?: (event: DispatchTokenAccepted) => void;
  readonly credentialsUrl: string;
  readonly webBaseUrl: string;
  /** SQLite namespace of the cell schema. */
  readonly namespace?: string;
  readonly idleMs?: number;
  /** How long an unused `/mcp` session is kept while its cell stays open. Defaults to 30 minutes. */
  readonly sessionIdleMs?: number;
  /** Most `/mcp` sessions one cell holds (default 256); the least recently used idle one makes room. */
  readonly maxSessionsPerCell?: number;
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
   * Take a cell whose route the platform moved here: the request's epoch is
   * newer than any the cell has served, so the worker that served it may be
   * gone without releasing it. Used instead of `claimCell` for that claim;
   * unset, the worker only ever waits for a release.
   */
  readonly takeOverCell?: (cellDir: string) => Promise<boolean>;
  /**
   * Give the access taken by `claimCell` back once the cell is closed. `false`
   * keeps the claim, so a later close or shutdown tries again.
   */
  readonly releaseCell?: (cellDir: string) => Promise<boolean>;
  /**
   * Called when a cell this worker believed it held refused a write: another
   * worker took it over. The host decides how to get its storage back (for
   * example remount the shared disk and restart).
   */
  readonly storageLost?: (cellDir: string) => void;
}

export interface SharedWorker {
  readonly handler: (request: Request) => Promise<Response>;
  /** Close idle cells and idle `/mcp` sessions now (the sweep timer calls this). */
  readonly sweep: () => Promise<void>;
  /** Close one tenant's cell once its in-flight requests finish. */
  readonly release: (tenant: string) => Promise<void>;
  readonly openCells: () => number;
  readonly tokenVersionCounts: () => DispatchTokenAccepted["counts"];
  /** Live `/mcp` sessions across the open cells. */
  readonly openSessions: () => Promise<number>;
  readonly dispose: () => Promise<void>;
}

interface Cell {
  readonly app: Promise<CellApp>;
  inFlight: number;
  lastUsed: number;
  /** Run once the cell has no request in flight. */
  readonly whenIdle: Array<() => void>;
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

/**
 * `POST` with a tenant-level token (empty `subject`): the platform takes the
 * cell back. The worker fences every token older than this one's epoch, refuses new requests for the cell, lets the ones in flight finish,
 * closes the cell and gives its claim back. `200` once the worker holds
 * nothing for the tenant, which is also the answer when it never did.
 */
export const CELL_RELEASE_PATH = "/api/cell/release";

const TENANT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Written by the platform onto the tenant's disk when it is provisioned. Its
 * presence proves the disk is mounted: a bare directory left behind by an
 * unmount is not enough.
 */
export const CELL_MARKER = ".executor-cell";

const text = (status: number, body: string) => new Response(body, { status });

const logDispatchTokenAccepted = (event: DispatchTokenAccepted) => {
  const line = JSON.stringify({ event: "shared_worker_dispatch_token_accepted", ...event });
  if (event.version === "v1") console.warn(line);
  else console.info(line);
};

export const makeSharedWorker = (options: SharedWorkerOptions): SharedWorker => {
  const namespace = options.namespace ?? "executor_local";
  const idleMs = options.idleMs ?? 10 * 60_000;
  const sessionIdleMs = options.sessionIdleMs ?? 30 * 60_000;
  const maxSessions = options.maxSessionsPerCell ?? 256;
  const cells = new Map<string, Cell>();
  const held = new Map<string, Promise<boolean>>();
  const closing = new Map<string, Promise<void>>();
  const releasing = new Map<string, Promise<boolean>>();
  const replayCache = new DispatchReplayCache();
  const counts = { v1: 0, v2: 0 };
  const tokenVersionCounts = () => ({ ...counts });
  const onDispatchTokenAccepted = options.onDispatchTokenAccepted ?? logDispatchTokenAccepted;
  const publicKey = options.publicKeys ?? options.publicKey;
  const verification = {
    expectedWorker: options.workerId ?? "",
    allowLegacy: options.allowLegacyTokens,
    legacyPublicKey: options.publicKey,
  };

  const claim = (tenant: string, moved: boolean): Promise<boolean> => {
    const existing = held.get(tenant);
    if (existing) return existing;
    const claimCell = (moved ? options.takeOverCell : undefined) ?? options.claimCell;
    if (!claimCell) return Promise.resolve(true);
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

  /**
   * Drops a cell whose storage refused a write. Its claim is not given back:
   * another worker holds it now, and the next request claims it afresh.
   */
  const abandon = (tenant: string) => {
    const cellDir = join(options.cellsDir, tenant);
    console.error(`[shared-worker] ${cellDir} refused a write; dropping the cell and its claim`);
    held.delete(tenant);
    const cell = cells.get(tenant);
    cells.delete(tenant);
    // Closing can fail on the storage that was just lost.
    void cell?.app.then((app) => app.dispose()).then(undefined, () => undefined);
    options.storageLost?.(cellDir);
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
          publicKey,
          verification,
          credentialsUrl: options.credentialsUrl,
          webBaseUrl: options.webBaseUrl,
          sessionIdleMs,
          maxSessions,
        }),
      );
      // A cell that fails to build must not keep its database open; the next request retries.
      built.then(undefined, () => db.close());
      return built;
    });
    const cell: Cell = { app, inFlight: 0, lastUsed: Date.now(), whenIdle: [] };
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
    const settled = closed.finally(() => {
      if (closing.get(tenant) === settled) closing.delete(tenant);
    });
    closing.set(tenant, settled);
    await settled;
  };

  const idle = (cell: Cell) =>
    cell.inFlight === 0
      ? Promise.resolve()
      : new Promise<void>((resolve) => cell.whenIdle.push(resolve));

  /** `false` when the claim could not be given back; the caller retries. */
  const handBack = (tenant: string): Promise<boolean> => {
    const running = releasing.get(tenant);
    if (running) return running;
    const released = (async () => {
      const cell = cells.get(tenant);
      if (cell) {
        await idle(cell);
        // A cell that failed to open has already dropped itself and its claim.
        await cell.app.then(
          () => close(tenant, cell),
          () => undefined,
        );
      } else {
        // A claim whose release failed earlier is still held with no cell open.
        await unclaim(tenant);
      }
      return !held.has(tenant);
    })().finally(() => releasing.delete(tenant));
    releasing.set(tenant, released);
    return released;
  };

  const releaseCell = async (claims: DispatchClaims): Promise<Response> => {
    if (claims.subject) return text(403, "only the tenant releases its cell");
    const tenant = claims.tenant;
    // A release or an idle close already under way decides what is still held.
    await Promise.allSettled([releasing.get(tenant), closing.get(tenant)]);
    // Nothing held: the directory is not this worker's to read or write.
    if (!(await (held.get(tenant) ?? Promise.resolve(cells.has(tenant)))))
      return text(200, "released");
    const fenced = fenceEpoch(join(options.cellsDir, tenant), claims.epoch);
    if (fenced === "stale") return text(409, "stale route epoch");
    if (fenced === "unwritable") {
      // Another worker took the cell: nothing here is left to give back.
      abandon(tenant);
      return text(200, "released");
    }
    return (await handBack(tenant))
      ? text(200, "released")
      : text(503, "cell could not be released");
  };

  const createCell = async (claims: DispatchClaims): Promise<Response> => {
    if (claims.subject) return text(403, "only the tenant creates its cell");
    const tenant = claims.tenant;
    const cellDir = join(options.cellsDir, tenant);
    const marker = join(cellDir, CELL_MARKER);
    // A release or an idle close already under way decides what is still held.
    await Promise.allSettled([releasing.get(tenant), closing.get(tenant)]);
    if (!existsSync(marker)) {
      // Only a claim proves the directory is on the shared disk.
      if (!options.claimCell && !options.createCells) return text(503, "cell not mounted");
      mkdirSync(cellDir, { recursive: true });
      if (!(await claim(tenant, false))) return text(503, "cell held by another worker");
      writeFileSync(marker, "");
    }
    // Also gives back a claim an earlier create call could not.
    if (!cells.has(tenant)) await unclaim(tenant);
    // A claim that could not be given back has not been flushed to the disk either.
    return held.has(tenant) && !cells.has(tenant)
      ? text(503, "cell could not be released")
      : text(200, "created");
  };

  const handler = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
    // Liveness for the load balancer: no tenant, no data.
    if (request.method === "GET" && path === "/api/health") {
      return text(200, "ok");
    }
    const token = bearerToken(request);
    if (!token) return text(401, "unauthorized");
    const op: DispatchOperation =
      path === CELL_RELEASE_PATH
        ? "cell:release"
        : path === CELL_CREATE_PATH
          ? "cell:create"
          : "data";
    const claims = verifyDispatchToken(token, publicKey, {
      ...verification,
      expectedAudience: op === "data" ? "executor-data" : "executor-lifecycle",
      expectedOp: op,
      replayCache,
    });
    if (!claims) return text(401, "unauthorized");
    if (!TENANT_ID.test(claims.tenant)) return text(400, "invalid tenant");
    const version = claims.v === 1 ? "v1" : "v2";
    counts[version] += 1;
    onDispatchTokenAccepted({ version, op, counts: tokenVersionCounts() });
    if (op === "cell:release") {
      return request.method === "POST" ? releaseCell(claims) : text(405, "method not allowed");
    }
    if (releasing.has(claims.tenant)) return text(503, "cell is being released");
    if (op === "cell:create") {
      return request.method === "POST" ? createCell(claims) : text(405, "method not allowed");
    }
    const credentialBearer = credentialsToken(request);
    if (credentialBearer) {
      const credentials = verifyDispatchToken(credentialBearer, publicKey, {
        ...verification,
        expectedAudience: "executor-credentials",
        expectedOp: "credentials",
        allowLegacy: false,
      });
      if (
        !credentials ||
        credentials.v !== 2 ||
        credentials.tenant !== claims.tenant ||
        credentials.subject !== claims.subject ||
        credentials.epoch !== claims.epoch ||
        !replayCache.consume(credentials.jti, credentials.exp)
      )
        return text(401, "unauthorized");
    }
    const cellDir = join(options.cellsDir, claims.tenant);
    if (!existsSync(join(cellDir, CELL_MARKER))) {
      if (!options.createCells) return text(503, "cell not mounted");
      mkdirSync(cellDir, { recursive: true });
      writeFileSync(join(cellDir, CELL_MARKER), "");
    }
    // Only a route the platform moved carries an epoch the cell has not served;
    // a replacement worker on the same route sees the epoch it already has and waits.
    const moved = isNewerEpoch(cellDir, claims.epoch);
    const claimed = claim(claims.tenant, moved);
    if (!(await claimed)) return text(503, "cell held by another worker");
    // The claim can be given back while this request waited for it.
    if (
      releasing.has(claims.tenant) ||
      (options.claimCell && held.get(claims.tenant) !== claimed)
    ) {
      return text(503, "cell is being released");
    }
    const admitted = admitEpoch(cellDir, claims.epoch);
    if (admitted === "stale") {
      if (!cells.has(claims.tenant)) await unclaim(claims.tenant);
      return text(409, "stale route epoch");
    }
    if (admitted === "unwritable") {
      abandon(claims.tenant);
      return text(503, "cell storage refused a write");
    }
    const cell = open(claims.tenant);
    cell.inFlight += 1;
    cell.lastUsed = Date.now();
    const callerToken = credentialBearer ?? (claims.v === 1 ? token : undefined);
    return withCallerToken(callerToken, async () => (await cell.app).handler(request)).finally(
      () => {
        cell.lastUsed = Date.now();
        leave(cell);
      },
    );
  };

  const leave = (cell: Cell) => {
    cell.inFlight -= 1;
    if (cell.inFlight === 0) for (const resolve of cell.whenIdle.splice(0)) resolve();
  };

  /** `false` for a cell whose disk is gone or refuses a write. Counts as in flight: the probe writes, so a release waits for it. */
  const storageHeld = async (tenant: string, cell: Cell): Promise<boolean> => {
    const cellDir = join(options.cellsDir, tenant);
    if (!existsSync(join(cellDir, CELL_MARKER))) return false;
    cell.inFlight += 1;
    return isWritable(cellDir).finally(() => leave(cell));
  };

  const sweep = async () => {
    // A cell taken over while it was open never sees a newer epoch here, so
    // its storage is checked on its own: a lost cell is dropped, not released.
    await Promise.all(
      [...cells].map(async ([tenant, cell]) => {
        if (await storageHeld(tenant, cell)) return;
        if (cells.get(tenant) === cell) abandon(tenant);
      }),
    );
    const cutoff = Date.now() - idleMs;
    await Promise.all(
      [...cells]
        .filter(([, cell]) => cell.lastUsed < cutoff)
        .map(([tenant, cell]) => close(tenant, cell)),
    );
    // A cell that failed to open has no sessions; its own handler drops it.
    await Promise.all(
      [...cells.values()].map((cell) =>
        cell.app.then(
          (app) => app.sweepSessions(),
          () => undefined,
        ),
      ),
    );
  };

  const timer = setInterval(
    () => void sweep(),
    Math.max(1_000, Math.min(idleMs, sessionIdleMs, 60_000)),
  );
  timer.unref();

  return {
    handler,
    sweep,
    release: async (tenant) => {
      const cell = cells.get(tenant);
      if (cell) await close(tenant, cell);
    },
    openCells: () => cells.size,
    tokenVersionCounts,
    openSessions: async () => {
      const counts = await Promise.all(
        [...cells.values()].map((cell) =>
          cell.app.then(
            (app) => app.openSessions(),
            () => 0,
          ),
        ),
      );
      return counts.reduce((total, count) => total + count, 0);
    },
    dispose: async () => {
      clearInterval(timer);
      await Promise.all([...cells].map(async ([, cell]) => (await cell.app).dispose()));
      cells.clear();
      // A cell closing on its own still has its database open; give its claim back after.
      await Promise.allSettled([...closing.values()]);
      await Promise.all([...held.keys()].map(unclaim));
    },
  };
};

import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";

import { makeSigner, startCredentialStore } from "./test-support";
import { CELL_RELEASE_PATH, makeSharedWorker, type SharedWorker } from "./worker";

const TINY_SPEC = JSON.stringify({
  openapi: "3.0.0",
  info: { title: "Tiny", version: "1.0.0" },
  servers: [{ url: "https://api.example.com" }],
  paths: {
    "/get": { get: { operationId: "httpGet", responses: { "200": { description: "ok" } } } },
  },
});

const { publicKey, mint } = makeSigner();
let store: Awaited<ReturnType<typeof startCredentialStore>>;
let worker: SharedWorker;
let cellsDir: string;

beforeAll(async () => {
  store = await startCredentialStore();
  cellsDir = mkdtempSync(join(tmpdir(), "shared-worker-"));
  worker = makeSharedWorker({
    cellsDir,
    publicKey,
    credentialsUrl: store.url,
    webBaseUrl: "http://localhost",
    createCells: true,
  });
});

afterAll(async () => {
  await worker.dispose();
  await store.close();
});

const call = (token: string, path: string, body?: unknown) =>
  worker.handler(
    new Request(`http://localhost${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

const connectionNames = async (token: string): Promise<string[]> => {
  const response = await call(token, "/api/connections");
  expect(response.status).toBe(200);
  const rows: ReadonlyArray<{ address: string }> = await response.json();
  return rows.map((row) => row.address);
};

describe("shared worker", () => {
  it("refuses requests without a valid platform token", async () => {
    const unsigned = await worker.handler(new Request("http://localhost/api/connections"));
    expect(unsigned.status).toBe(401);
    expect((await call("garbage", "/api/connections")).status).toBe(401);
  });

  it("keeps users apart inside a cell and forwards each caller's own token", async () => {
    const alice = mint({ tenant: "agent-a", subject: "user:alice" });
    const bob = mint({ tenant: "agent-a", subject: "user:bob" });

    const added = await call(alice, "/api/openapi/specs", {
      spec: { kind: "blob", value: TINY_SPEC },
      slug: "tiny",
      baseUrl: "",
    });
    expect(added.status).toBe(200);

    for (const [token, name] of [
      [alice, "alice"],
      [bob, "bob"],
    ] as const) {
      const created = await call(token, "/api/connections", {
        owner: "user",
        name,
        integration: "tiny",
        template: "bearer",
        value: `secret-${name}`,
      });
      expect(created.status).toBe(200);
    }

    const aliceSees = await connectionNames(alice);
    const bobSees = await connectionNames(bob);
    expect(aliceSees.some((address) => address.includes("alice"))).toBe(true);
    expect(aliceSees.some((address) => address.includes("bob"))).toBe(false);
    expect(bobSees.some((address) => address.includes("alice"))).toBe(false);

    const stored = [...store.items];
    expect(
      stored.find(([, value]) => value === "secret-alice")?.[0].startsWith(`Bearer ${alice}|`),
    ).toBe(true);
    expect(
      stored.find(([, value]) => value === "secret-bob")?.[0].startsWith(`Bearer ${bob}|`),
    ).toBe(true);
  });

  it("refuses a tenant whose cell is not mounted", async () => {
    const strict = makeSharedWorker({
      cellsDir,
      publicKey,
      credentialsUrl: store.url,
      webBaseUrl: "http://localhost",
    });
    const response = await strict.handler(
      new Request("http://localhost/api/connections", {
        headers: { authorization: `Bearer ${mint({ tenant: "agent-unmounted", subject: "" })}` },
      }),
    );
    expect(response.status).toBe(503);
    expect(existsSync(join(cellsDir, "agent-unmounted"))).toBe(false);

    // An unmount can leave the bare mount point behind; that is still not a cell.
    mkdirSync(join(cellsDir, "agent-unmounted"));
    const leftover = await strict.handler(
      new Request("http://localhost/api/connections", {
        headers: { authorization: `Bearer ${mint({ tenant: "agent-unmounted", subject: "" })}` },
      }),
    );
    expect(leftover.status).toBe(503);
    expect(existsSync(join(cellsDir, "agent-unmounted", "data.db"))).toBe(false);
    await strict.dispose();
  });

  it("gives each tenant its own cell", async () => {
    const other = mint({ tenant: "agent-b", subject: "user:alice" });
    expect(await connectionNames(other)).toEqual([]);
    expect(existsSync(join(cellsDir, "agent-a", "data.db"))).toBe(true);
    expect(existsSync(join(cellsDir, "agent-b", "data.db"))).toBe(true);
  });

  it("fences routes older than the epoch the cell has served", async () => {
    expect(
      (await call(mint({ tenant: "agent-c", subject: "", epoch: 2 }), "/api/connections")).status,
    ).toBe(200);
    expect(
      (await call(mint({ tenant: "agent-c", subject: "", epoch: 1 }), "/api/connections")).status,
    ).toBe(409);
    expect(
      (await call(mint({ tenant: "agent-c", subject: "", epoch: 3 }), "/api/connections")).status,
    ).toBe(200);
  });

  it("closes a released cell and reopens it with its data intact", async () => {
    const alice = mint({ tenant: "agent-a", subject: "user:alice" });
    await worker.release("agent-a");
    expect(await connectionNames(alice)).toEqual(
      expect.arrayContaining([expect.stringContaining("alice")]),
    );
  });

  it("serves concurrent callers across tenants with their own identities", async () => {
    const tokens = Array.from({ length: 40 }, (_, index) =>
      mint({ tenant: `agent-load-${index % 8}`, subject: `user:${index}` }),
    );
    const statuses = await Promise.all(
      tokens.map(async (token) => (await call(token, "/api/connections")).status),
    );
    expect(statuses.every((status) => status === 200)).toBe(true);
  });

  it("drops a cell that fails to build instead of keeping its database open", async () => {
    const misconfigured = makeSharedWorker({
      cellsDir,
      publicKey,
      credentialsUrl: "http://store.example.com",
      webBaseUrl: "http://localhost",
      createCells: true,
    });
    const call = () =>
      misconfigured.handler(
        new Request("http://localhost/api/connections", {
          headers: { authorization: `Bearer ${mint({ tenant: "agent-broken", subject: "" })}` },
        }),
      );
    await expect(call()).rejects.toThrow();
    await expect(call()).rejects.toThrow();
    expect(misconfigured.openCells()).toBe(0);
    await misconfigured.dispose();
  });
});

describe("shared worker cell claims", () => {
  it("serves a cell only after claiming it, refuses one another worker holds, and releases on close", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shared-worker-claims-"));
    const events: string[] = [];
    const claimable = new Set(["agent-free"]);
    const claimed = makeSharedWorker({
      cellsDir: dir,
      publicKey,
      credentialsUrl: store.url,
      webBaseUrl: "http://localhost",
      createCells: true,
      claimCell: async (cellDir) => {
        events.push(`claim ${cellDir.slice(dir.length + 1)}`);
        return claimable.has(cellDir.slice(dir.length + 1));
      },
      releaseCell: async (cellDir) => {
        events.push(`release ${cellDir.slice(dir.length + 1)}`);
        return true;
      },
    });
    const get = (tenant: string) =>
      claimed.handler(
        new Request("http://localhost/api/connections", {
          headers: { authorization: `Bearer ${mint({ tenant, subject: "" })}` },
        }),
      );

    expect((await get("agent-held")).status).toBe(503);
    expect(claimed.openCells()).toBe(0);
    expect((await get("agent-free")).status).toBe(200);
    expect((await get("agent-free")).status).toBe(200);
    await claimed.release("agent-free");
    await claimed.dispose();

    expect(events).toEqual(["claim agent-held", "claim agent-free", "release agent-free"]);
  });
});

describe("shared worker claim release", () => {
  it("gives back a claim taken for a request refused as stale", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shared-worker-stale-"));
    const events: string[] = [];
    const make = () =>
      makeSharedWorker({
        cellsDir: dir,
        publicKey,
        credentialsUrl: store.url,
        webBaseUrl: "http://localhost",
        createCells: true,
        claimCell: async () => {
          events.push("claim");
          return true;
        },
        releaseCell: async () => {
          events.push("release");
          return true;
        },
      });
    const get = (target: SharedWorker, epoch: number) =>
      target.handler(
        new Request("http://localhost/api/connections", {
          headers: { authorization: `Bearer ${mint({ tenant: "agent-s", subject: "", epoch })}` },
        }),
      );

    const current = make();
    expect((await get(current, 5)).status).toBe(200);
    await current.dispose();
    events.length = 0;

    const late = make();
    expect((await get(late, 3)).status).toBe(409);
    expect(events).toEqual(["claim", "release"]);
    await late.dispose();
    expect(events).toEqual(["claim", "release"]);
  });
});

describe("shared worker failed release", () => {
  it("keeps a claim whose release failed and retries it on shutdown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shared-worker-release-"));
    const releases: boolean[] = [];
    const flaky = makeSharedWorker({
      cellsDir: dir,
      publicKey,
      credentialsUrl: store.url,
      webBaseUrl: "http://localhost",
      createCells: true,
      claimCell: async () => true,
      releaseCell: async () => {
        const ok = releases.length > 0;
        releases.push(ok);
        return ok;
      },
    });
    const response = await flaky.handler(
      new Request("http://localhost/api/connections", {
        headers: { authorization: `Bearer ${mint({ tenant: "agent-r", subject: "" })}` },
      }),
    );
    expect(response.status).toBe(200);
    await flaky.release("agent-r");
    await flaky.dispose();
    expect(releases).toEqual([false, true]);
  });
});

describe("shared worker cell release call", () => {
  const setup = (releaseOk: () => boolean = () => true) => {
    const dir = mkdtempSync(join(tmpdir(), "shared-worker-handback-"));
    const events: string[] = [];
    const target = makeSharedWorker({
      cellsDir: dir,
      publicKey,
      credentialsUrl: store.url,
      webBaseUrl: "http://localhost",
      createCells: true,
      claimCell: async () => {
        events.push("claim");
        return true;
      },
      releaseCell: async () => {
        events.push("release");
        return releaseOk();
      },
    });
    const send = (path: string, claims: { subject?: string; epoch?: number }, method = "GET") =>
      target.handler(
        new Request(`http://localhost${path}`, {
          method,
          headers: {
            authorization: `Bearer ${mint({ tenant: "agent-h", subject: "", ...claims })}`,
          },
        }),
      );
    return {
      target,
      events,
      get: (epoch: number) => send("/api/connections", { epoch }),
      release: (epoch: number, subject = "") => send(CELL_RELEASE_PATH, { epoch, subject }, "POST"),
      send,
    };
  };

  it("closes the cell, gives its claim back and fences the epoch it served", async () => {
    const { target, events, get, release } = setup();
    expect((await get(1)).status).toBe(200);
    expect((await release(2)).status).toBe(200);
    expect(target.openCells()).toBe(0);
    expect(events).toEqual(["claim", "release"]);

    expect((await get(1)).status).toBe(409);
    expect((await get(2)).status).toBe(200);
    await target.dispose();
  });

  it("answers without claiming a cell it does not hold", async () => {
    const { target, events, release } = setup();
    expect((await release(1)).status).toBe(200);
    expect(events).toEqual([]);
    await target.dispose();
  });

  it("refuses a stale epoch, a user's token and other methods, and keeps serving", async () => {
    const { target, events, get, release, send } = setup();
    expect((await get(5)).status).toBe(200);
    expect((await release(4)).status).toBe(409);
    expect((await release(6, "user:alice")).status).toBe(403);
    expect((await send(CELL_RELEASE_PATH, { epoch: 6 })).status).toBe(405);
    expect(target.openCells()).toBe(1);
    expect(events).toEqual(["claim"]);
    expect((await get(5)).status).toBe(200);
    await target.dispose();
  });

  it("reports a claim it could not give back and gives it back on the next call", async () => {
    let ok = false;
    const { target, events, get, release } = setup(() => ok);
    expect((await get(1)).status).toBe(200);
    expect((await release(2)).status).toBe(503);
    ok = true;
    expect((await release(2)).status).toBe(200);
    expect(events).toEqual(["claim", "release", "release"]);
    await target.dispose();
    expect(events).toEqual(["claim", "release", "release"]);
  });

  it("waits for an idle close under way before answering", async () => {
    let finish = (_ok: boolean) => {};
    const dir = mkdtempSync(join(tmpdir(), "shared-worker-closing-"));
    const events: string[] = [];
    const target = makeSharedWorker({
      cellsDir: dir,
      publicKey,
      credentialsUrl: store.url,
      webBaseUrl: "http://localhost",
      createCells: true,
      claimCell: async () => true,
      releaseCell: () => {
        events.push("release");
        return new Promise<boolean>((resolve) => {
          finish = resolve;
        });
      },
    });
    const send = (path: string, method: string) =>
      target.handler(
        new Request(`http://localhost${path}`, {
          method,
          headers: { authorization: `Bearer ${mint({ tenant: "agent-i", subject: "" })}` },
        }),
      );
    expect((await send("/api/connections", "GET")).status).toBe(200);
    const closed = target.release("agent-i");
    const answered = send(CELL_RELEASE_PATH, "POST").then((response) => {
      events.push(`answered ${response.status}`);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events).toEqual(["release"]);
    finish(true);
    await Promise.all([closed, answered]);
    expect(events).toEqual(["release", "answered 200"]);
    await target.dispose();
  });
});

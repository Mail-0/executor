import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "@effect/vitest";

import { makeSigner, startCredentialStore } from "./test-support";
import { EXECUTOR_CREDENTIALS_TOKEN_HEADER } from "./token";
import {
  CELL_CREATE_PATH,
  CELL_MARKER,
  CELL_RELEASE_PATH,
  makeSharedWorker,
  type SharedWorker,
  type SharedWorkerOptions,
} from "./worker";

const TINY_SPEC = JSON.stringify({
  openapi: "3.0.0",
  info: { title: "Tiny", version: "1.0.0" },
  servers: [{ url: "https://api.example.com" }],
  paths: {
    "/get": {
      get: {
        operationId: "httpGet",
        responses: { "200": { description: "ok" } },
      },
    },
  },
});

const { publicKey, mint, mintScoped } = makeSigner();
let store: Awaited<ReturnType<typeof startCredentialStore>>;
let worker: SharedWorker;
let cellsDir: string;

beforeAll(async () => {
  store = await startCredentialStore();
  cellsDir = mkdtempSync(join(tmpdir(), "shared-worker-"));
  worker = makeSharedWorker({
    cellsDir,
    publicKey,
    workerId: "worker-a",
    credentialsUrl: store.url,
    webBaseUrl: "http://localhost",
    createCells: true,
  });
});

afterAll(async () => {
  await worker.dispose();
  await store.close();
});

const call = (token: string, path: string, body?: unknown, credentials?: string) =>
  worker.handler(
    new Request(`http://localhost${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...(credentials === undefined ? {} : { [EXECUTOR_CREDENTIALS_TOKEN_HEADER]: credentials }),
      },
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
  it.each(["callback", "default logger"])(
    "reports accepted dispatch versions via %s",
    async (sink) => {
      const accepted = vi.fn<NonNullable<SharedWorkerOptions["onDispatchTokenAccepted"]>>();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const target = makeSharedWorker({
        cellsDir,
        publicKey,
        workerId: "worker-a",
        credentialsUrl: store.url,
        webBaseUrl: "http://localhost",
        createCells: true,
        onDispatchTokenAccepted: sink === "callback" ? accepted : undefined,
      });
      const tenant = sink === "callback" ? "telemetry-callback" : "telemetry-default";
      const post = (token: string) =>
        target.handler(
          new Request(`http://localhost${CELL_CREATE_PATH}`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
          }),
        );

      onTestFinished(async () => {
        warn.mockRestore();
        info.mockRestore();
        await target.dispose();
      });

      expect(target.tokenVersionCounts()).toEqual({ v1: 0, v2: 0 });
      const scoped = mintScoped({ tenant, aud: "executor-lifecycle", op: "cell:create" });
      expect((await post("invalid")).status).toBe(401);
      expect((await post(mint({ tenant: "../invalid", subject: "" }))).status).toBe(400);
      expect((await post(mint({ tenant, subject: "" }))).status).toBe(200);
      expect((await post(scoped)).status).toBe(200);
      expect((await post(scoped)).status).toBe(401);
      expect(target.tokenVersionCounts()).toEqual({ v1: 1, v2: 1 });

      const legacy = { version: "v1", op: "cell:create", counts: { v1: 1, v2: 0 } };
      const current = { version: "v2", op: "cell:create", counts: { v1: 1, v2: 1 } };
      const event = "shared_worker_dispatch_token_accepted";
      expect(accepted.mock.calls).toEqual(sink === "callback" ? [[legacy], [current]] : []);
      expect(warn.mock.calls).toEqual(
        sink === "default logger" ? [[JSON.stringify({ event, ...legacy })]] : [],
      );
      expect(info.mock.calls).toEqual(
        sink === "default logger" ? [[JSON.stringify({ event, ...current })]] : [],
      );
    },
  );

  it("refuses requests without a valid platform token", async () => {
    const unsigned = await worker.handler(new Request("http://localhost/api/connections"));
    expect(unsigned.status).toBe(401);
    expect((await call("garbage", "/api/connections")).status).toBe(401);
  });

  it("rejects a token at endpoints outside its audience", async () => {
    const data = mintScoped();
    const lifecycle = mintScoped({ aud: "executor-lifecycle", op: "cell:create" });
    const credentials = mintScoped({ aud: "executor-credentials", op: "credentials" });

    expect((await call(data, CELL_CREATE_PATH, {})).status).toBe(401);
    expect((await call(lifecycle, "/api/connections")).status).toBe(401);
    expect((await call(credentials, "/api/connections")).status).toBe(401);
    expect((await call(credentials, CELL_CREATE_PATH, {})).status).toBe(401);
    expect((await call(credentials, CELL_RELEASE_PATH, {})).status).toBe(401);
    expect((await call(lifecycle, CELL_CREATE_PATH, {})).status).toBe(200);
    expect((await call(data, "/api/connections")).status).toBe(200);
  });

  it("rejects data and lifecycle tokens for a different worker", async () => {
    const data = mintScoped({ worker: "worker-b" });
    const lifecycle = mintScoped({
      aud: "executor-lifecycle",
      op: "cell:create",
      worker: "worker-b",
    });
    expect((await call(data, "/api/connections")).status).toBe(401);
    expect((await call(lifecycle, CELL_CREATE_PATH, {})).status).toBe(401);
  });

  it("rejects lifecycle tokens for a different operation", async () => {
    const create = mintScoped({ aud: "executor-lifecycle", op: "cell:create" });
    const release = mintScoped({ aud: "executor-lifecycle", op: "cell:release" });
    expect((await call(create, CELL_RELEASE_PATH, {})).status).toBe(401);
    expect((await call(release, CELL_CREATE_PATH, {})).status).toBe(401);
  });

  it("rejects replayed data and lifecycle tokens", async () => {
    const data = mintScoped();
    const create = mintScoped({ aud: "executor-lifecycle", op: "cell:create" });
    const release = mintScoped({ aud: "executor-lifecycle", op: "cell:release" });
    expect((await call(data, "/api/connections")).status).toBe(200);
    expect((await call(data, "/api/connections")).status).toBe(401);
    expect((await call(create, CELL_CREATE_PATH, {})).status).toBe(200);
    expect((await call(create, CELL_CREATE_PATH, {})).status).toBe(401);
    expect((await call(release, CELL_RELEASE_PATH, {})).status).toBe(200);
    expect((await call(release, CELL_RELEASE_PATH, {})).status).toBe(401);
  });

  it("forwards only a separate, matching credential-plane token for a scoped request", async () => {
    const tenant = "agent-split";
    const subject = "user:alice";
    const mintData = () => mintScoped({ tenant, subject });
    const credentials = mintScoped({
      tenant,
      subject,
      aud: "executor-credentials",
      op: "credentials",
    });
    const wrongSubject = mintScoped({
      tenant,
      subject: "user:bob",
      aud: "executor-credentials",
      op: "credentials",
    });
    expect(
      (
        await call(mintData(), "/api/openapi/specs", {
          spec: { kind: "blob", value: TINY_SPEC },
          slug: "tiny",
          baseUrl: "",
        })
      ).status,
    ).toBe(200);
    const connection = {
      owner: "user",
      name: "scoped",
      integration: "tiny",
      template: "bearer",
      value: "scoped-value",
    };

    const before = store.callers.length;
    expect((await call(mintData(), "/api/connections", connection)).ok).toBe(false);
    expect((await call(mintData(), "/api/connections", connection, mintData())).status).toBe(401);
    expect((await call(mintData(), "/api/connections", connection, wrongSubject)).status).toBe(401);
    expect(store.callers).toHaveLength(before);
    expect((await call(mintData(), "/api/connections", connection, credentials)).status).toBe(200);
    expect(store.callers.slice(before)).toEqual([`Bearer ${credentials}`]);
    expect((await call(mintData(), "/api/connections", connection, credentials)).status).toBe(401);
  });

  it("accepts legacy tokens during rollout and rejects them in strict mode", async () => {
    const legacy = mint({ tenant: "agent-scoped", subject: "" });
    expect((await call(legacy, "/api/connections")).status).toBe(200);
    const strict = makeSharedWorker({
      cellsDir,
      publicKeys: new Map([["default", publicKey]]),
      workerId: "worker-a",
      allowLegacyTokens: false,
      credentialsUrl: store.url,
      webBaseUrl: "http://localhost",
    });
    const request = (token: string) =>
      new Request("http://localhost/api/connections", {
        headers: { authorization: `Bearer ${token}` },
      });
    const rejected = await strict.handler(request(legacy));
    const accepted = await strict.handler(request(mintScoped())).finally(strict.dispose);
    expect(rejected.status).toBe(401);
    expect(accepted.status).toBe(200);
  });

  it("reports a forbidden credential write when creating a connection", async () => {
    const token = mint({ tenant: "agent-denied", subject: "user:alice" });
    store.deniedWriters.add(`Bearer ${token}`);
    const added = await call(token, "/api/openapi/specs", {
      spec: { kind: "blob", value: TINY_SPEC },
      slug: "tiny",
      baseUrl: "",
    });
    expect(added.status).toBe(200);
    const response = await call(token, "/api/connections", {
      owner: "org",
      name: "default",
      integration: "tiny",
      template: "bearer",
      value: "denied-value",
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ _tag: "CredentialForbidden" });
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
        headers: {
          authorization: `Bearer ${mint({ tenant: "agent-unmounted", subject: "" })}`,
        },
      }),
    );
    expect(response.status).toBe(503);
    expect(existsSync(join(cellsDir, "agent-unmounted"))).toBe(false);

    // An unmount can leave the bare mount point behind; that is still not a cell.
    mkdirSync(join(cellsDir, "agent-unmounted"));
    const leftover = await strict.handler(
      new Request("http://localhost/api/connections", {
        headers: {
          authorization: `Bearer ${mint({ tenant: "agent-unmounted", subject: "" })}`,
        },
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
          headers: {
            authorization: `Bearer ${mint({ tenant: "agent-broken", subject: "" })}`,
          },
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
          headers: {
            authorization: `Bearer ${mint({ tenant: "agent-s", subject: "", epoch })}`,
          },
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
        headers: {
          authorization: `Bearer ${mint({ tenant: "agent-r", subject: "" })}`,
        },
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
          headers: {
            authorization: `Bearer ${mint({ tenant: "agent-i", subject: "" })}`,
          },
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

describe("shared worker takeover", () => {
  it("takes a cell over only for an epoch newer than the one the cell has served", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shared-worker-takeover-"));
    const events: string[] = [];
    const options = {
      cellsDir: dir,
      publicKey,
      credentialsUrl: store.url,
      webBaseUrl: "http://localhost",
      createCells: true,
      claimCell: async () => {
        events.push("claim");
        return true;
      },
      takeOverCell: async () => {
        events.push("take over");
        return true;
      },
      releaseCell: async () => true,
    };
    const get = (worker: SharedWorker, epoch: number) =>
      worker.handler(
        new Request("http://localhost/api/connections", {
          headers: {
            authorization: `Bearer ${mint({ tenant: "agent-moved", subject: "", epoch })}`,
          },
        }),
      );

    // The route arrives at epoch 3; a later bump while this worker holds the cell claims nothing.
    const first = makeSharedWorker(options);
    expect((await get(first, 3)).status).toBe(200);
    expect((await get(first, 4)).status).toBe(200);
    await first.dispose();
    expect(events).toEqual(["take over"]);

    // A replacement worker on the same route waits for the release instead of forcing it.
    const replacement = makeSharedWorker(options);
    expect((await get(replacement, 4)).status).toBe(200);
    await replacement.release("agent-moved");
    // A stale route is refused without a takeover; the moved route takes the cell over.
    expect((await get(replacement, 3)).status).toBe(409);
    expect((await get(replacement, 5)).status).toBe(200);
    await replacement.dispose();
    expect(events).toEqual(["take over", "claim", "claim", "take over"]);
  });

  it("takes over a cell whose release fenced the new epoch and never gave the claim back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shared-worker-half-release-"));
    const base = {
      cellsDir: dir,
      publicKey,
      credentialsUrl: store.url,
      webBaseUrl: "http://localhost",
      createCells: true,
    };
    const call = (worker: SharedWorker, epoch: number, path = "/api/connections") =>
      worker.handler(
        new Request(`http://localhost${path}`, {
          method: path === CELL_RELEASE_PATH ? "POST" : "GET",
          headers: {
            authorization: `Bearer ${mint({ tenant: "agent-half", subject: "", epoch })}`,
          },
        }),
      );

    // The old worker fences epoch 2 and then fails to give the claim back, as if it died there.
    const old = makeSharedWorker({
      ...base,
      claimCell: async () => true,
      releaseCell: async () => false,
    });
    expect((await call(old, 1)).status).toBe(200);
    expect((await call(old, 2, CELL_RELEASE_PATH)).status).toBe(503);

    const events: string[] = [];
    const next = makeSharedWorker({
      ...base,
      claimCell: async () => {
        events.push("claim");
        return false;
      },
      takeOverCell: async () => {
        events.push("take over");
        return true;
      },
      releaseCell: async () => true,
    });
    expect((await call(next, 1)).status).toBe(503);
    expect((await call(next, 2)).status).toBe(200);
    expect(events).toEqual(["claim", "take over"]);
    expect((await call(next, 1)).status).toBe(409);
    await next.dispose();
  });

  it("drops a cell whose storage refuses the new epoch and claims it afresh", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shared-worker-storage-lost-"));
    const events: string[] = [];
    const lost: string[] = [];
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
      takeOverCell: async () => {
        events.push("take over");
        return true;
      },
      releaseCell: async () => {
        events.push("release");
        return true;
      },
      storageLost: (cellDir) => lost.push(cellDir),
    });
    const get = (epoch: number) =>
      target.handler(
        new Request("http://localhost/api/connections", {
          headers: {
            authorization: `Bearer ${mint({ tenant: "agent-lost", subject: "", epoch })}`,
          },
        }),
      );
    expect((await get(0)).status).toBe(200);

    // Another worker took the cell: the epoch record can no longer be written here.
    const blocker = join(dir, "agent-lost", "epoch.tmp");
    mkdirSync(blocker);
    expect((await get(1)).status).toBe(503);
    expect(target.openCells()).toBe(0);
    expect(lost).toEqual([join(dir, "agent-lost")]);

    // Once the storage is back the worker takes the moved cell instead of trusting its old claim.
    rmSync(blocker, { recursive: true });
    expect((await get(1)).status).toBe(200);
    expect(events).toEqual(["claim", "take over"]);
    await target.dispose();
  });

  it("drops an open cell whose storage stopped taking writes, without a newer epoch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shared-worker-storage-lost-open-"));
    const events: string[] = [];
    const lost: string[] = [];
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
        return true;
      },
      storageLost: (cellDir) => lost.push(cellDir),
    });
    const get = () =>
      target.handler(
        new Request("http://localhost/api/connections", {
          headers: {
            authorization: `Bearer ${mint({ tenant: "agent-open", subject: "", epoch: 3 })}`,
          },
        }),
      );
    expect((await get()).status).toBe(200);
    await target.sweep();
    expect(target.openCells()).toBe(1);
    expect(lost).toEqual([]);

    // Another worker took the cell at a newer epoch; this one is never sent it.
    const blocker = join(dir, "agent-open", "probe.tmp");
    mkdirSync(blocker);
    await target.sweep();
    expect(target.openCells()).toBe(0);
    expect(lost).toEqual([join(dir, "agent-open")]);
    expect(events).toEqual(["claim"]);

    rmSync(blocker, { recursive: true });
    expect((await get()).status).toBe(200);
    expect(events).toEqual(["claim", "claim"]);

    // An unmount leaves a writable directory without the disk's marker.
    rmSync(join(dir, "agent-open", CELL_MARKER));
    await target.sweep();
    expect(target.openCells()).toBe(0);
    expect(lost).toEqual([join(dir, "agent-open"), join(dir, "agent-open")]);
    await target.dispose();
  });

  it("refuses a moved cell it could not take over and falls back to a plain claim without a takeover hook", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shared-worker-takeover-refused-"));
    const events: string[] = [];
    const base = {
      cellsDir: dir,
      publicKey,
      credentialsUrl: store.url,
      webBaseUrl: "http://localhost",
      createCells: true,
      claimCell: async () => {
        events.push("claim");
        return true;
      },
    };
    const get = (worker: SharedWorker) =>
      worker.handler(
        new Request("http://localhost/api/connections", {
          headers: {
            authorization: `Bearer ${mint({ tenant: "agent-kept", subject: "", epoch: 2 })}`,
          },
        }),
      );

    const refused = makeSharedWorker({
      ...base,
      takeOverCell: async () => false,
    });
    expect((await get(refused)).status).toBe(503);
    expect(refused.openCells()).toBe(0);
    await refused.dispose();

    const plain = makeSharedWorker(base);
    expect((await get(plain)).status).toBe(200);
    await plain.dispose();
    expect(events).toEqual(["claim"]);
  });

  it("does not take over a cell whose recorded epoch cannot be read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shared-worker-takeover-unreadable-"));
    mkdirSync(join(dir, "agent-unreadable", "epoch"), { recursive: true });
    mkdirSync(join(dir, "agent-garbled"));
    writeFileSync(join(dir, "agent-garbled", "epoch"), "not a number");
    const events: string[] = [];
    const cautious = makeSharedWorker({
      cellsDir: dir,
      publicKey,
      credentialsUrl: store.url,
      webBaseUrl: "http://localhost",
      createCells: true,
      claimCell: async () => {
        events.push("claim");
        return false;
      },
      takeOverCell: async () => {
        events.push("take over");
        return true;
      },
    });
    for (const tenant of ["agent-unreadable", "agent-garbled"]) {
      const response = await cautious.handler(
        new Request("http://localhost/api/connections", {
          headers: {
            authorization: `Bearer ${mint({ tenant, subject: "", epoch: 9 })}`,
          },
        }),
      );
      expect(response.status).toBe(503);
    }
    await cautious.dispose();
    expect(events).toEqual(["claim", "claim"]);
  });
});

describe("shared worker cell creation", () => {
  const create = (target: SharedWorker, tenant: string, subject = "", method = "POST") =>
    target.handler(
      new Request(`http://localhost${CELL_CREATE_PATH}`, {
        method,
        headers: {
          authorization: `Bearer ${mint({ tenant, subject, epoch: 1 })}`,
        },
      }),
    );

  it("creates an empty cell for the tenant, hands the claim back, and then serves it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shared-worker-create-"));
    const events: string[] = [];
    const claimable = new Set(["agent-new"]);
    const creating = makeSharedWorker({
      cellsDir: dir,
      publicKey,
      credentialsUrl: store.url,
      webBaseUrl: "http://localhost",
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
      creating.handler(
        new Request("http://localhost/api/connections", {
          headers: {
            authorization: `Bearer ${mint({ tenant, subject: "", epoch: 1 })}`,
          },
        }),
      );

    expect((await get("agent-new")).status).toBe(503);
    expect((await create(creating, "agent-new", "user:alice")).status).toBe(403);
    expect((await create(creating, "agent-new", "", "GET")).status).toBe(405);
    expect(existsSync(join(dir, "agent-new", CELL_MARKER))).toBe(false);

    expect((await create(creating, "agent-new")).status).toBe(200);
    expect(existsSync(join(dir, "agent-new", CELL_MARKER))).toBe(true);
    expect(existsSync(join(dir, "agent-new", "data.db"))).toBe(false);
    expect(creating.openCells()).toBe(0);
    expect(events).toEqual(["claim agent-new", "release agent-new"]);

    // Asking again changes nothing and claims nothing.
    expect((await create(creating, "agent-new")).status).toBe(200);
    expect(events).toEqual(["claim agent-new", "release agent-new"]);

    expect((await get("agent-new")).status).toBe(200);
    // A cell another worker holds is not this worker's to mark.
    expect((await create(creating, "agent-held")).status).toBe(503);
    expect(existsSync(join(dir, "agent-held", CELL_MARKER))).toBe(false);
    await creating.dispose();
  });

  it("creates nothing when it cannot prove the disk is mounted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shared-worker-create-strict-"));
    const strict = makeSharedWorker({
      cellsDir: dir,
      publicKey,
      credentialsUrl: store.url,
      webBaseUrl: "http://localhost",
    });
    expect((await create(strict, "agent-new")).status).toBe(503);
    expect(existsSync(join(dir, "agent-new"))).toBe(false);
    const unsigned = await strict.handler(
      new Request(`http://localhost${CELL_CREATE_PATH}`, { method: "POST" }),
    );
    expect(unsigned.status).toBe(401);
    await strict.dispose();
  });

  it("answers 503 when the new cell could not be handed back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shared-worker-create-release-"));
    let releases = 0;
    const flaky = makeSharedWorker({
      cellsDir: dir,
      publicKey,
      credentialsUrl: store.url,
      webBaseUrl: "http://localhost",
      claimCell: async () => true,
      releaseCell: async () => ++releases > 1,
    });
    expect((await create(flaky, "agent-new")).status).toBe(503);
    // Asking again gives the kept claim back before answering.
    expect((await create(flaky, "agent-new")).status).toBe(200);
    expect(releases).toBe(2);
    await flaky.dispose();
    expect(releases).toBe(2);
  });
});

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { makeSigner, startCredentialStore } from "./test-support";
import { makeSharedWorker, type SharedWorker } from "./worker";

const { publicKey, mint } = makeSigner();
let store: Awaited<ReturnType<typeof startCredentialStore>>;
let worker: SharedWorker;

beforeAll(async () => {
  store = await startCredentialStore();
  worker = makeSharedWorker({
    cellsDir: mkdtempSync(join(tmpdir(), "shared-worker-mcp-")),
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

// Every request carries a freshly minted token, as the platform's client does.
const connect = async (claims: () => { tenant: string; subject: string }) => {
  const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
    fetch: (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${mint(claims())}`);
      return worker.handler(new Request(url, { ...init, headers }));
    },
  });
  const client = new Client({ name: "test", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);
  return { client, transport };
};

const callSession = (sessionId: string, claims: { tenant: string; subject: string }) =>
  worker.handler(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId,
        "mcp-protocol-version": "2025-06-18",
        authorization: `Bearer ${mint(claims)}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
  );

const deleteSession = (sessionId: string, claims: { tenant: string; subject: string }) =>
  worker.handler(
    new Request("http://localhost/mcp", {
      method: "DELETE",
      headers: { "mcp-session-id": sessionId, authorization: `Bearer ${mint(claims)}` },
    }),
  );

const withWorker = async (
  options: { sessionIdleMs?: number; maxSessionsPerCell?: number },
  run: (worker: SharedWorker) => Promise<void>,
) => {
  const scoped = makeSharedWorker({
    cellsDir: mkdtempSync(join(tmpdir(), "shared-worker-mcp-")),
    publicKey,
    credentialsUrl: store.url,
    webBaseUrl: "http://localhost",
    createCells: true,
    ...options,
  });
  const outer = worker;
  worker = scoped;
  await run(scoped).finally(async () => {
    worker = outer;
    await scoped.dispose();
  });
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("shared worker /mcp", () => {
  it("answers health without a token", async () => {
    const response = await worker.handler(new Request("http://localhost/api/health"));
    expect(response.status).toBe(200);
  });

  it("serves MCP to a signed caller across requests with fresh tokens", async () => {
    const { client } = await connect(() => ({ tenant: "agent-m", subject: "user:alice" }));
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toContain("execute");
    await client.close();
  });

  it("refuses an unsigned MCP request", async () => {
    const response = await worker.handler(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      }),
    );
    expect(response.status).toBe(401);
  });

  it("serves paused-execution lookups to the session's owner only", async () => {
    const { client, transport } = await connect(() => ({
      tenant: "agent-m",
      subject: "user:alice",
    }));
    const path = `/api/mcp-sessions/${transport.sessionId}/executions/missing`;
    const get = (token?: string) =>
      worker.handler(
        new Request(`http://localhost${path}`, {
          headers: token ? { authorization: `Bearer ${token}` } : {},
        }),
      );
    expect((await get()).status).toBe(401);
    expect((await get(mint({ tenant: "agent-m", subject: "user:alice" }))).status).toBe(404);
    expect((await get(mint({ tenant: "agent-m", subject: "user:bob" }))).status).not.toBe(200);
    await client.close();
  });

  it("refuses another subject on an existing session", async () => {
    let subject = "user:alice";
    const { client } = await connect(() => ({ tenant: "agent-m", subject }));
    subject = "user:bob";
    await expect(client.listTools()).rejects.toThrow();
    await client.close();
  });

  it("closes a session on its owner's DELETE and on nobody else's", async () => {
    const alice = { tenant: "agent-d", subject: "user:alice" };
    const { transport } = await connect(() => alice);
    const sessionId = transport.sessionId ?? "";
    expect(await worker.openSessions()).toBeGreaterThan(0);
    const before = await worker.openSessions();

    expect(
      (await deleteSession(sessionId, { tenant: "agent-d", subject: "user:bob" })).status,
    ).toBe(403);
    // Another tenant's token reaches that tenant's own cell, which has no such session.
    expect(
      (await deleteSession(sessionId, { tenant: "agent-e", subject: "user:alice" })).status,
    ).toBe(404);
    expect((await callSession(sessionId, alice)).status).toBe(200);

    expect((await deleteSession(sessionId, alice)).status).toBe(200);
    expect((await callSession(sessionId, alice)).status).toBe(404);
    expect(await worker.openSessions()).toBe(before - 1);
  });

  it("closes an abandoned session while its cell stays busy", async () => {
    await withWorker({ sessionIdleMs: 200 }, async (scoped) => {
      const alice = { tenant: "agent-i", subject: "user:alice" };
      const abandoned = await connect(() => alice);
      const live = await connect(() => alice);
      const abandonedId = abandoned.transport.sessionId ?? "";
      const liveId = live.transport.sessionId ?? "";
      expect(await scoped.openSessions()).toBe(2);

      await pause(150);
      expect((await callSession(liveId, alice)).status).toBe(200);
      await pause(150);
      await scoped.sweep();

      expect(scoped.openCells()).toBe(1);
      expect(await scoped.openSessions()).toBe(1);
      expect((await callSession(abandonedId, alice)).status).toBe(404);
      expect((await callSession(liveId, alice)).status).toBe(200);
    });
  });

  it("holds at most the configured sessions per cell, dropping the least recently used", async () => {
    await withWorker({ maxSessionsPerCell: 2 }, async (scoped) => {
      const alice = { tenant: "agent-c", subject: "user:alice" };
      const first = await connect(() => alice);
      const second = await connect(() => alice);
      await pause(5);
      expect((await callSession(first.transport.sessionId ?? "", alice)).status).toBe(200);
      // A request that opens no session, here from another subject, closes nothing.
      const rejected = await worker.handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${mint({ tenant: "agent-c", subject: "user:bob" })}`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
      );
      expect(rejected.status).toBe(400);
      expect(await scoped.openSessions()).toBe(2);
      expect((await callSession(first.transport.sessionId ?? "", alice)).status).toBe(200);

      const third = await connect(() => alice);

      expect(await scoped.openSessions()).toBe(2);
      expect((await callSession(second.transport.sessionId ?? "", alice)).status).toBe(404);
      expect((await callSession(first.transport.sessionId ?? "", alice)).status).toBe(200);
      expect((await callSession(third.transport.sessionId ?? "", alice)).status).toBe(200);

      // Creates racing for the last slots still leave the cell at its cap.
      await Promise.all([connect(() => alice), connect(() => alice)]);
      expect(await scoped.openSessions()).toBe(2);

      // Another tenant's sessions do not count against this cell.
      await connect(() => ({ tenant: "agent-o", subject: "" }));
      expect(await scoped.openSessions()).toBe(3);
    });
  });
});

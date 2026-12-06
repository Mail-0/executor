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
});

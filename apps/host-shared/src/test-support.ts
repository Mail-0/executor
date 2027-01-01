import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { Schema } from "effect";

import type { DispatchClaims } from "./token";

const decodeBody = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ value: Schema.String })),
);

export const makeSigner = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const encode = (claims: DispatchClaims, key: KeyObject): string => {
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    return `${payload}.${sign(null, Buffer.from(payload), key).toString("base64url")}`;
  };
  const mint = (
    claims: { tenant: string; subject: string; epoch?: number; exp?: number },
    key: KeyObject = privateKey,
  ): string => encode({ v: 1, epoch: 0, exp: Date.now() + 60_000, ...claims }, key);
  const mintScoped = (claims: Partial<Omit<Extract<DispatchClaims, { v: 2 }>, "v">> = {}): string =>
    encode(
      {
        v: 2,
        kid: "default",
        aud: "executor-data",
        worker: "worker-a",
        op: "data",
        jti: randomUUID(),
        tenant: "agent-scoped",
        subject: "",
        epoch: 0,
        exp: Date.now() + 60_000,
        ...claims,
      },
      privateKey,
    );
  return { publicKey, mint, mintScoped };
};

/** An in-memory credential store that records which caller token each request carried. */
export const startCredentialStore = async () => {
  const deniedWriters = new Set<string>();
  const items = new Map<string, string>();
  const callers: string[] = [];
  const server: Server = createServer((request, response) => {
    callers.push(request.headers.authorization ?? "");
    const id = decodeURIComponent((request.url ?? "").split("/items/")[1] ?? "");
    const key = `${request.headers.authorization}|${id}`;
    if (request.method === "GET") {
      const value = items.get(key);
      response.writeHead(value === undefined ? 404 : 200, { "content-type": "application/json" });
      response.end(value === undefined ? "" : JSON.stringify({ value }));
      return;
    }
    if (request.method === "DELETE") {
      items.delete(key);
      response.writeHead(204).end();
      return;
    }
    if (deniedWriters.has(request.headers.authorization ?? "")) {
      response.writeHead(403).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = decodeBody(Buffer.concat(chunks).toString("utf8"));
      items.set(key, body.value);
      response.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    deniedWriters,
    items,
    callers,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

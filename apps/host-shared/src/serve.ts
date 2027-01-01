import { createPublicKey, type KeyObject } from "node:crypto";

import { Option, Schema } from "effect";

import { makeSharedWorker } from "./worker";

const required = (name: string): string => {
  const value = process.env[name]?.trim();
  if (!value) {
    // oxlint-disable-next-line executor/no-try-catch-or-throw, executor/no-error-constructor -- boundary: refuse to boot without configuration
    throw new Error(`${name} is required`);
  }
  return value;
};

// Optional shell hooks around a cell's lifetime, run as `sh -c "$HOOK" _ <cellDir>`;
// on a shared disk they take and give back the cell's write delegation.
const hook = (name: string) => {
  const command = process.env[name]?.trim();
  if (!command) return undefined;
  return async (cellDir: string): Promise<boolean> => {
    const proc = Bun.spawn(["sh", "-c", command, "_", cellDir], {
      stdout: "inherit",
      stderr: "inherit",
    });
    return (await proc.exited) === 0;
  };
};
const claimHook = hook("EXECUTOR_CELL_CLAIM_COMMAND");
const takeOverHook = hook("EXECUTOR_CELL_TAKEOVER_COMMAND");
const releaseHook = hook("EXECUTOR_CELL_RELEASE_COMMAND");
// Run when a held cell refuses a write because another worker took it over,
// e.g. to remount the shared disk; at most one run at a time.
const storageLostHook = hook("EXECUTOR_STORAGE_LOST_COMMAND");
let recovering = false;
const storageLost = (cellDir: string) => {
  if (!storageLostHook || recovering) return;
  recovering = true;
  void storageLostHook(cellDir).finally(() => {
    recovering = false;
  });
};

// Optional overrides of the `/mcp` session reclaim: EXECUTOR_SESSION_IDLE_MS
// (default 30 minutes) and EXECUTOR_CELL_MAX_SESSIONS (default 256).
const positive = (name: string): number | undefined => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : undefined;
};

const decodePublicKeys = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

const readPublicKeys = (serialized: string): ReadonlyMap<string, KeyObject> => {
  const keys = Option.getOrNull(decodePublicKeys(serialized));
  if (!keys || Object.keys(keys).length === 0 || Object.hasOwn(keys, "")) {
    console.error("EXECUTOR_PLATFORM_PUBLIC_KEYS must be a non-empty JSON map of key IDs to PEMs");
    process.exit(1);
  }
  return new Map(Object.entries(keys).map(([kid, pem]) => [kid, createPublicKey(pem)]));
};

const allowLegacyTokens = process.env.EXECUTOR_ALLOW_LEGACY_TOKENS?.trim() !== "false";
const workerId = allowLegacyTokens
  ? process.env.EXECUTOR_WORKER_ID?.trim()
  : required("EXECUTOR_WORKER_ID");

const serializedKeys = process.env.EXECUTOR_PLATFORM_PUBLIC_KEYS?.trim();
const publicKeyPem = process.env.EXECUTOR_PLATFORM_PUBLIC_KEY?.trim();
const publicKey = publicKeyPem
  ? createPublicKey(publicKeyPem)
  : serializedKeys
    ? undefined
    : createPublicKey(required("EXECUTOR_PLATFORM_PUBLIC_KEY"));
const publicKeys = serializedKeys
  ? readPublicKeys(serializedKeys)
  : publicKey &&
    new Map([[process.env.EXECUTOR_PLATFORM_PUBLIC_KEY_ID?.trim() || "default", publicKey]]);

const worker = makeSharedWorker({
  cellsDir: required("EXECUTOR_CELLS_DIR"),
  publicKey,
  publicKeys,
  workerId,
  allowLegacyTokens,
  credentialsUrl: required("EXECUTOR_CREDENTIALS_URL"),
  webBaseUrl: required("EXECUTOR_WEB_BASE_URL"),
  sessionIdleMs: positive("EXECUTOR_SESSION_IDLE_MS"),
  maxSessionsPerCell: positive("EXECUTOR_CELL_MAX_SESSIONS"),
  claimCell: claimHook,
  takeOverCell: takeOverHook,
  releaseCell: releaseHook,
  storageLost,
});

// Tool executions can wait on slow upstreams for minutes; Bun's default 10 s
// idle timeout would drop the connection before the reply.
const server = Bun.serve({
  port: Number(process.env.PORT ?? 4789),
  idleTimeout: 255,
  fetch: worker.handler,
});

const shutdown = () => {
  void server
    .stop()
    .then(() => worker.dispose())
    .then(() => process.exit(0));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

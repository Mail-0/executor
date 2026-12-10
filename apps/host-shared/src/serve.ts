import { createPublicKey } from "node:crypto";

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

const worker = makeSharedWorker({
  cellsDir: required("EXECUTOR_CELLS_DIR"),
  publicKey: createPublicKey(required("EXECUTOR_PLATFORM_PUBLIC_KEY")),
  credentialsUrl: required("EXECUTOR_CREDENTIALS_URL"),
  webBaseUrl: required("EXECUTOR_WEB_BASE_URL"),
  claimCell: claimHook,
  takeOverCell: takeOverHook,
  releaseCell: releaseHook,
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

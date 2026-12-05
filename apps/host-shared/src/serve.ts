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

const worker = makeSharedWorker({
  cellsDir: required("EXECUTOR_CELLS_DIR"),
  publicKey: createPublicKey(required("EXECUTOR_PLATFORM_PUBLIC_KEY")),
  credentialsUrl: required("EXECUTOR_CREDENTIALS_URL"),
  webBaseUrl: required("EXECUTOR_WEB_BASE_URL"),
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

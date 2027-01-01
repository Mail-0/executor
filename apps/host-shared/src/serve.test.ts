import { describe, expect, it } from "@effect/vitest";
import { spawnSync } from "node:child_process";

import { makeSigner } from "./test-support";

describe("shared worker startup", () => {
  const publicKey = makeSigner().publicKey.export({ type: "spki", format: "pem" }).toString();

  it.each([{}, { EXECUTOR_WORKER_ID: "  " }])(
    "requires a worker ID in strict mode (%j)",
    (workerEnv) => {
      const result = spawnSync("bun", ["--env-file=/dev/null", "run", "serve.ts"], {
        cwd: new URL(".", import.meta.url),
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          EXECUTOR_ALLOW_LEGACY_TOKENS: "false",
          EXECUTOR_PLATFORM_PUBLIC_KEY: publicKey,
          EXECUTOR_CELLS_DIR: "/",
          EXECUTOR_CREDENTIALS_URL: "https://platform.example",
          EXECUTOR_WEB_BASE_URL: "https://worker.example",
          PORT: "0",
          ...workerEnv,
        },
        timeout: 3_000,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("EXECUTOR_WORKER_ID is required");
    },
  );
});

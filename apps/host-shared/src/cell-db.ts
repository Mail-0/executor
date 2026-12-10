import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import {
  createDrizzleRuntimeSchemaFromTables,
  ensureDrizzleRuntimeSchemaFromTables,
} from "@executor-js/fumadb/adapters/drizzle";
import {
  collectTables,
  createExecutorFumaDb,
  type ExecutorDbHandle,
} from "@executor-js/api/server";

export const CELL_SCHEMA_VERSION = "1.0.0";

/**
 * Open one tenant's SQLite cell. `synchronous = FULL` because the file lives on
 * a network-backed disk where a commit must be durable before it is acked.
 */
export const openCellDb = async (path: string, namespace: string): Promise<ExecutorDbHandle> => {
  mkdirSync(dirname(path), { recursive: true });
  const client = createClient({ url: `file:${resolve(path)}` });
  await client.execute("PRAGMA foreign_keys = ON");
  await client.execute("PRAGMA journal_mode = WAL");
  await client.execute("PRAGMA busy_timeout = 5000");
  await client.execute("PRAGMA synchronous = FULL");

  const options = {
    tables: collectTables(),
    namespace,
    version: CELL_SCHEMA_VERSION,
    provider: "sqlite" as const,
  };
  const drizzleDb = drizzle({ client, schema: createDrizzleRuntimeSchemaFromTables(options) });
  await ensureDrizzleRuntimeSchemaFromTables(drizzleDb, options);
  const { db, fuma } = createExecutorFumaDb(drizzleDb, options);

  return {
    db,
    fuma,
    close: async () => {
      // Storage that refuses the checkpoint must not keep the handle open.
      await client.execute("PRAGMA wal_checkpoint(TRUNCATE)").finally(() => client.close());
    },
  };
};

import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Routing-epoch fence. The platform bumps a tenant's epoch every time it moves
// the tenant's cell to another worker. The highest epoch a cell has served is
// persisted inside the cell itself, so a worker that still holds a stale route
// (lower epoch) is refused even after the cell has moved on.
// ---------------------------------------------------------------------------

const EPOCH_FILE = "epoch";

const parseEpoch = (raw: string): number | undefined => {
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
};

/** The highest epoch the cell has served, 0 for a fresh cell; `undefined` when the record cannot be read. */
const readEpoch = (cellDir: string): number | undefined => {
  // oxlint-disable-next-line executor/no-try-catch-or-throw -- boundary: a fresh cell has no epoch file yet
  try {
    return parseEpoch(readFileSync(join(cellDir, EPOCH_FILE), "utf8"));
  } catch (error) {
    return isMissing(error) ? 0 : undefined;
  }
};

const isMissing = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

/**
 * `true` when `epoch` is newer than every epoch the cell has served, which only
 * a route the platform moved carries. An unreadable record is not newer: the
 * caller must not take a cell over on a read error.
 */
export const isNewerEpoch = (cellDir: string, epoch: number): boolean => {
  const current = readEpoch(cellDir);
  return current !== undefined && epoch > current;
};

const writeEpoch = (cellDir: string, epoch: number): void => {
  const temporary = join(cellDir, `${EPOCH_FILE}.tmp`);
  const fd = openSync(temporary, "w");
  writeSync(fd, String(epoch));
  fsyncSync(fd);
  closeSync(fd);
  renameSync(temporary, join(cellDir, EPOCH_FILE));
};

/** `true` when `epoch` may use the cell; records it when it is newer. */
export const admitEpoch = (cellDir: string, epoch: number): boolean => {
  const current = readEpoch(cellDir) ?? 0;
  if (epoch < current) return false;
  if (epoch > current) writeEpoch(cellDir, epoch);
  return true;
};

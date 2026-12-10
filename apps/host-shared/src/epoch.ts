import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Routing-epoch fence. The platform bumps a tenant's epoch every time it moves
// the tenant's cell to another worker. The highest epoch a cell has served is
// persisted inside the cell itself, so a worker that still holds a stale route
// (lower epoch) is refused even after the cell has moved on.
// ---------------------------------------------------------------------------

const EPOCH_FILE = "epoch";
// The epoch a release call fenced the cell at. Kept apart from the epoch the
// cell has served: a worker that records it and then dies before giving the
// cell back must still look moved to the worker the route now names.
const FENCE_FILE = "fence";

const parseEpoch = (raw: string): number | undefined => {
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
};

/** The epoch recorded in `file`, 0 when there is none; `undefined` when the record cannot be read. */
const readEpoch = (cellDir: string, file: string): number | undefined => {
  // oxlint-disable-next-line executor/no-try-catch-or-throw -- boundary: a fresh cell has no epoch file yet
  try {
    return parseEpoch(readFileSync(join(cellDir, file), "utf8"));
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
  const served = readEpoch(cellDir, EPOCH_FILE);
  return served !== undefined && epoch > served;
};

/** `false` when the cell's storage refused the write. */
const writeEpoch = (cellDir: string, file: string, epoch: number): boolean => {
  const temporary = join(cellDir, `${file}.tmp`);
  // oxlint-disable-next-line executor/no-try-catch-or-throw -- boundary: a cell another worker took over is read-only here
  try {
    const fd = openSync(temporary, "w");
    // oxlint-disable-next-line executor/no-try-catch-or-throw -- boundary: the descriptor is closed whether or not the write lands
    try {
      writeSync(fd, String(epoch));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, join(cellDir, file));
    return true;
  } catch {
    return false;
  }
};

/** `unwritable`: the epoch is newer but the cell's storage refused the record, so the cell is not this worker's. */
export type EpochAdmission = "admitted" | "stale" | "unwritable";

const record = (cellDir: string, file: string, epoch: number): EpochAdmission => {
  const served = readEpoch(cellDir, EPOCH_FILE) ?? 0;
  const fenced = readEpoch(cellDir, FENCE_FILE) ?? 0;
  if (epoch < Math.max(served, fenced)) return "stale";
  if (epoch <= (file === EPOCH_FILE ? served : fenced)) return "admitted";
  return writeEpoch(cellDir, file, epoch) ? "admitted" : "unwritable";
};

/** Whether `epoch` may use the cell; records it as served when it is newer. */
export const admitEpoch = (cellDir: string, epoch: number): EpochAdmission =>
  record(cellDir, EPOCH_FILE, epoch);

/**
 * Fences every epoch older than `epoch` without counting it as served, so the
 * worker the route moves to still sees a newer epoch and may take the cell over.
 */
export const fenceEpoch = (cellDir: string, epoch: number): EpochAdmission =>
  record(cellDir, FENCE_FILE, epoch);

const PROBE_FILE = "probe.tmp";

/**
 * Whether the cell's storage still takes a write. A cell another worker took
 * over refuses it, at any route epoch.
 */
export const isWritable = (cellDir: string): Promise<boolean> => {
  const probe = join(cellDir, PROBE_FILE);
  return writeFile(probe, "", { flush: true })
    .then(() => rm(probe, { force: true }))
    .then(
      () => true,
      () => false,
    );
};

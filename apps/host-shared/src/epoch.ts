import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Routing-epoch fence. The platform bumps a tenant's epoch every time it moves
// the tenant's cell to another worker. The highest epoch a cell has served is
// persisted inside the cell itself, so a worker that still holds a stale route
// (lower epoch) is refused even after the cell has moved on.
// ---------------------------------------------------------------------------

const EPOCH_FILE = "epoch";

/** The highest epoch the cell has served; 0 for a cell that has served none. */
export const recordedEpoch = (cellDir: string): number => {
  const raw = (() => {
    // oxlint-disable-next-line executor/no-try-catch-or-throw -- boundary: a fresh cell has no epoch file yet
    try {
      return readFileSync(join(cellDir, EPOCH_FILE), "utf8");
    } catch {
      return "0";
    }
  })();
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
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
  const current = recordedEpoch(cellDir);
  if (epoch < current) return false;
  if (epoch > current) writeEpoch(cellDir, epoch);
  return true;
};

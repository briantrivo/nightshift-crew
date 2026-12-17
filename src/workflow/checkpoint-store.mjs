import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Atomic disk-backed checkpoint store for crash-safe Night Shift workflows.
 * Writes `checkpoint.json.tmp` and atomically renames to `checkpoint.json`,
 * while appending every superstep transition to `checkpoints.jsonl`.
 */
export class CheckpointStore {
  /**
   * @param {object} [options]
   * @param {string} [options.stateDir] - Directory containing checkpoint state files.
   */
  constructor(options = {}) {
    this.stateDir = options.stateDir ?? path.resolve(process.cwd(), "state");
    this.checkpointPath = path.join(this.stateDir, "checkpoint.json");
    this.tracePath = path.join(this.stateDir, "checkpoints.jsonl");
    mkdirSync(this.stateDir, { recursive: true });
  }

  /**
   * Atomically persist a checkpoint snapshot and append to JSONL trace.
   * @param {Record<string, unknown>} snapshot
   * @returns {Record<string, unknown>}
   */
  save(snapshot) {
    mkdirSync(this.stateDir, { recursive: true });
    const record = {
      ...snapshot,
      updatedAt: new Date().toISOString()
    };
    const tmpPath = `${this.checkpointPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    renameSync(tmpPath, this.checkpointPath);
    appendFileSync(this.tracePath, `${JSON.stringify(record)}\n`, "utf8");
    return record;
  }

  /**
   * Load the latest checkpoint snapshot if present.
   * @returns {Record<string, unknown> | null}
   */
  load() {
    if (!existsSync(this.checkpointPath)) {
      return null;
    }
    const raw = readFileSync(this.checkpointPath, "utf8").trim();
    if (!raw) {
      return null;
    }
    return JSON.parse(raw);
  }

  /**
   * Read the append-only checkpoint trace history.
   * @returns {Array<Record<string, unknown>>}
   */
  readHistory() {
    if (!existsSync(this.tracePath)) {
      return [];
    }
    const lines = readFileSync(this.tracePath, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return lines.map((line) => JSON.parse(line));
  }

  /**
   * Determine whether a saved shift exists and has not finished yet.
   * @returns {boolean}
   */
  hasPendingRecovery() {
    const latest = this.load();
    if (!latest) {
      return false;
    }
    return latest.status !== "completed";
  }
}

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Append-only side-effect ledger (`state/effects.jsonl`) guaranteeing
 * idempotency across hard kills (`SIGKILL` / `taskkill /F`).
 */
export class IdempotencyLedger {
  /**
   * @param {object} [options]
   * @param {string} [options.stateDir] - Directory containing `effects.jsonl`.
   */
  constructor(options = {}) {
    this.stateDir = options.stateDir ?? path.resolve(process.cwd(), "state");
    this.ledgerPath = path.join(this.stateDir, "effects.jsonl");
    mkdirSync(this.stateDir, { recursive: true });
  }

  /**
   * Build a deterministic idempotency key for a shift, task, and step.
   * @param {string} shiftId
   * @param {string} taskId
   * @param {string} step
   * @returns {string}
   */
  static buildKey(shiftId, taskId, step) {
    return `${shiftId}:${taskId}:${step}`;
  }

  /**
   * Read all recorded side effects keyed by idempotency key.
   * @returns {Map<string, Record<string, unknown>>}
   */
  loadMap() {
    const map = new Map();
    if (!existsSync(this.ledgerPath)) {
      return map;
    }
    const lines = readFileSync(this.ledgerPath, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    for (const line of lines) {
      const entry = JSON.parse(line);
      if (typeof entry.key === "string" && entry.key.length > 0) {
        map.set(entry.key, entry);
      }
    }
    return map;
  }

  /**
   * Look up a previously committed effect by key.
   * @param {string} key
   * @returns {Record<string, unknown> | undefined}
   */
  get(key) {
    return this.loadMap().get(key);
  }

  /**
   * Check whether a key has already been recorded.
   * @param {string} key
   * @returns {boolean}
   */
  has(key) {
    return this.loadMap().has(key);
  }

  /**
   * Record a committed side-effect result.
   * @param {string} key
   * @param {Record<string, unknown>} result
   * @returns {Record<string, unknown>}
   */
  record(key, result) {
    mkdirSync(this.stateDir, { recursive: true });
    const entry = {
      key,
      recordedAt: new Date().toISOString(),
      result
    };
    appendFileSync(this.ledgerPath, `${JSON.stringify(entry)}\n`, "utf8");
    return entry;
  }

  /**
   * Execute `fn` only if `key` has not yet been recorded; otherwise return the cached result.
   * @template T
   * @param {string} key
   * @param {() => Promise<T> | T} fn
   * @returns {Promise<{ cached: boolean, value: T }>}
   */
  async executeOnce(key, fn) {
    const existing = this.get(key);
    if (existing) {
      return { cached: true, value: /** @type {T} */ (existing.result) };
    }
    const value = await fn();
    this.record(key, /** @type {Record<string, unknown>} */ (value));
    return { cached: false, value };
  }
}

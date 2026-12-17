import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

/**
 * Dual-format logger writing human-readable lines to `runs/night-shift.log`
 * and structured JSON lines to `runs/night-shift.jsonl`.
 */
export class ShiftLogger {
  /**
   * @param {object} [options]
   * @param {string} [options.runsDir] - Directory where log files are stored.
   * @param {string} [options.logFileName] - Text log filename.
   * @param {string} [options.jsonlFileName] - JSONL log filename.
   * @param {boolean} [options.echoConsole] - Whether to also write to stdout.
   */
  constructor(options = {}) {
    const runsDir = options.runsDir ?? path.resolve(process.cwd(), "runs");
    this.runsDir = runsDir;
    this.logPath = path.join(runsDir, options.logFileName ?? "night-shift.log");
    this.jsonlPath = path.join(runsDir, options.jsonlFileName ?? "night-shift.jsonl");
    this.echoConsole = options.echoConsole ?? true;
    mkdirSync(runsDir, { recursive: true });
  }

  /**
   * Write a log entry to both `.log` and `.jsonl`.
   * @param {string} level - INFO | WARN | ERROR | RECOVERY
   * @param {string} component - Emitting agent or module name.
   * @param {string} message - Human-readable message.
   * @param {Record<string, unknown>} [details] - Structured metadata.
   */
  log(level, component, message, details = {}) {
    const timestamp = new Date().toISOString();
    const normalizedLevel = String(level).toUpperCase();
    const line = `[${timestamp}] [${normalizedLevel}] [${component}] ${message}`;

    appendFileSync(this.logPath, `${line}\n`, "utf8");
    const entry = { timestamp, level: normalizedLevel, component, message, ...details };
    appendFileSync(this.jsonlPath, `${JSON.stringify(entry)}\n`, "utf8");

    if (this.echoConsole) {
      process.stdout.write(`${line}\n`);
    }
  }

  /**
   * Log an informational event.
   * @param {string} component
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  info(component, message, details) {
    this.log("INFO", component, message, details);
  }

  /**
   * Log a warning event.
   * @param {string} component
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  warn(component, message, details) {
    this.log("WARN", component, message, details);
  }

  /**
   * Log an error event.
   * @param {string} component
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  error(component, message, details) {
    this.log("ERROR", component, message, details);
  }

  /**
   * Log a crash-recovery event (`[RECOVERY]`).
   * @param {string} component
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  recovery(component, message, details) {
    this.log("RECOVERY", component, message, details);
  }
}

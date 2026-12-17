import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { CommandSubagentRunner, createShellSubagentProfile } from "@future-agi/omega-core";

export const DEFAULT_TIRION_MAX_RETRIES = 2;
export const DEFAULT_TIRION_TIMEOUT_MS = 180_000;

/**
 * Resolve the `tirion` executable path on Windows or POSIX systems.
 * @param {string} [preferredBin]
 * @returns {string}
 */
export function resolveTirionBinary(preferredBin) {
  if (preferredBin && preferredBin.trim().length > 0) {
    return preferredBin.trim();
  }
  if (process.env.TIRION_BIN && process.env.TIRION_BIN.trim().length > 0) {
    return process.env.TIRION_BIN.trim();
  }
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const localCandidate = path.join(process.env.LOCALAPPDATA, "Programs", "tirion", "tirion.exe");
    if (existsSync(localCandidate)) {
      return localCandidate;
    }
  }
  return "tirion";
}

/**
 * Build verified headless CLI arguments for `tirion 0.5.0+` using stdin (`--prompt -`).
 * @param {object} [options]
 * @param {string} [options.cwd]
 * @param {number} [options.timeoutSec]
 * @param {string} [options.mode]
 * @param {string} [options.format]
 * @returns {string[]}
 */
export function buildTirionArgs(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const timeoutSec = Math.max(10, Math.round(options.timeoutSec ?? 180));
  const mode = options.mode ?? "build";
  const format = options.format ?? "result-json";
  return [
    "-C",
    cwd,
    "--mode",
    mode,
    "--prompt",
    "-",
    "--format",
    format,
    "--prompt-permission-mode",
    "allow-and-record",
    "--timeout",
    String(timeoutSec),
    "--ephemeral",
    "--quiet"
  ];
}

/**
 * Compute SHA-256 hex digest of a prompt string for audit logging without leaking raw content.
 * @param {string} prompt
 * @returns {string}
 */
export function hashPrompt(prompt) {
  return createHash("sha256").update(String(prompt), "utf8").digest("hex");
}

/**
 * Parse Tirion `--format result-json` stdout when JSON is present, falling back cleanly to plain text.
 * @param {string} stdout
 * @returns {{ parsed: Record<string, unknown> | null, answer: string }}
 */
export function parseTirionOutput(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) {
    return { parsed: null, answer: "" };
  }
  try {
    const parsed = JSON.parse(trimmed);
    const answer = typeof parsed.result === "string"
      ? parsed.result
      : typeof parsed.answer === "string"
        ? parsed.answer
        : trimmed;
    return { parsed, answer };
  } catch {
    return { parsed: null, answer: trimmed };
  }
}

/**
 * Bridge wrapping Omega's `CommandSubagentRunner` to invoke headless `tirion --prompt`
 * with bounded retries, SHA-256 prompt auditing, and deterministic test injection.
 */
export class TirionBridge {
  /**
   * @param {object} [options]
   * @param {string} [options.binaryPath]
   * @param {number} [options.timeoutMs]
   * @param {number} [options.maxRetries]
   * @param {boolean} [options.dryRun]
   * @param {CommandSubagentRunner | { run: (input: Record<string, unknown>) => Promise<Record<string, unknown>> }} [options.subagentRunner]
   * @param {import("../logging/shift-logger.mjs").ShiftLogger} [options.logger]
   */
  constructor(options = {}) {
    this.binaryPath = resolveTirionBinary(options.binaryPath);
    this.timeoutMs = options.timeoutMs ?? (Number(process.env.TIRION_TIMEOUT_MS) || DEFAULT_TIRION_TIMEOUT_MS);
    this.maxRetries = Math.min(DEFAULT_TIRION_MAX_RETRIES, Math.max(0, options.maxRetries ?? DEFAULT_TIRION_MAX_RETRIES));
    this.dryRun = options.dryRun ?? process.env.NIGHTSHIFT_DRY_RUN === "true";
    this.subagentRunner = options.subagentRunner ?? new CommandSubagentRunner({ defaultTimeoutMs: this.timeoutMs });
    this.logger = options.logger;
  }

  /**
   * Run a single headless Tirion attempt via Omega's `CommandSubagentRunner`.
   * @param {string} prompt
   * @param {string} cwd
   * @param {number} timeoutMs
   * @returns {Promise<Record<string, unknown>>}
   */
  async invokeOnce(prompt, cwd, timeoutMs) {
    if (this.dryRun) {
      return {
        status: "succeeded",
        exitCode: 0,
        durationMs: 12,
        stdout: JSON.stringify({ ok: true, dryRun: true, result: "Dry-run patch prepared." }),
        stderr: "",
        timedOut: false
      };
    }

    const args = buildTirionArgs({ cwd, timeoutSec: Math.ceil(timeoutMs / 1000) });
    const profile = createShellSubagentProfile({
      id: "tirion-cli-worker",
      name: "Tirion Headless CLI Worker",
      runtime: "code-agent",
      command: this.binaryPath,
      args,
      cwd,
      timeoutMs
    });

    return this.subagentRunner.run({
      task: "Apply bounded remediation patch via headless Tirion CLI",
      profile,
      sandbox: { mode: "workspace", workspaceRoot: cwd },
      stdin: prompt,
      cwd,
      timeoutMs
    });
  }

  /**
   * Execute a headless `tirion --prompt` task with bounded retries (`<= 2` retries).
   * @param {object} request
   * @param {string} request.taskId
   * @param {string} request.prompt
   * @param {string} [request.cwd]
   * @param {number} [request.timeoutMs]
   * @returns {Promise<{ ok: boolean, taskId: string, promptSha256: string, attempts: number, exitCode: number, durationMs: number, answer: string, stderr: string, error?: string }>}
   */
  async runFix(request) {
    const cwd = request.cwd ?? process.cwd();
    const timeoutMs = request.timeoutMs ?? this.timeoutMs;
    const promptSha256 = hashPrompt(request.prompt);
    const totalAttempts = this.maxRetries + 1;

    let lastResult = null;
    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      const result = await this.invokeOnce(request.prompt, cwd, timeoutMs);
      lastResult = result;
      const exitCode = Number(result.exitCode ?? 1);
      const durationMs = Number(result.durationMs ?? 0);
      const { answer } = parseTirionOutput(String(result.stdout ?? ""));

      this.logger?.info("TirionBridge", `Task ${request.taskId} attempt ${attempt}/${totalAttempts} exit=${exitCode}`, {
        taskId: request.taskId,
        promptSha256,
        attempt,
        exitCode,
        durationMs
      });

      if (result.status === "succeeded" && exitCode === 0) {
        return {
          ok: true,
          taskId: request.taskId,
          promptSha256,
          attempts: attempt,
          exitCode,
          durationMs,
          answer,
          stderr: String(result.stderr ?? "")
        };
      }
    }

    return {
      ok: false,
      taskId: request.taskId,
      promptSha256,
      attempts: totalAttempts,
      exitCode: Number(lastResult?.exitCode ?? 1),
      durationMs: Number(lastResult?.durationMs ?? 0),
      answer: parseTirionOutput(String(lastResult?.stdout ?? "")).answer,
      stderr: String(lastResult?.stderr ?? ""),
      error: `Tirion exited with code ${lastResult?.exitCode ?? "unknown"} after ${totalAttempts} attempt(s).`
    };
  }
}

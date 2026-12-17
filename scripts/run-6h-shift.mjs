#!/usr/bin/env node
import path from "node:path";
import {
  buildMorningSummary,
  createNightShiftDependencies,
  resumeNightShift,
  startNightShift
} from "../src/workflow/night-shift-workflow.mjs";

/**
 * Parse numeric CLI flags like `--hours 6.25` or `--interval-min 15`.
 * @param {string[]} argv
 * @param {string} flag
 * @param {number} fallback
 * @returns {number}
 */
function readNumericFlag(argv, flag, fallback) {
  const idx = argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= argv.length) {
    return fallback;
  }
  const parsed = Number.parseFloat(argv[idx + 1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Sleep for `ms` milliseconds while honoring an abort signal.
 * @param {number} ms
 * @param {AbortSignal} signal
 */
function sleepWithAbort(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

/**
 * Run an unattended 6h+ Night Shift supervisor loop with heartbeat cycles,
 * crash recovery on startup if a pending checkpoint exists, and automatic Morning Brief generation.
 */
async function main() {
  const argv = process.argv.slice(2);
  const targetHours = readNumericFlag(argv, "--hours", 6.25);
  const intervalMinutes = readNumericFlag(argv, "--interval-min", 15);
  const maxCycles = Math.floor(readNumericFlag(argv, "--max-cycles", 0));
  const dryRun = argv.includes("--dry-run") || process.env.NIGHTSHIFT_DRY_RUN === "true";
  const cwd = path.resolve(import.meta.dirname, "..");

  const deps = createNightShiftDependencies({ cwd, dryRun, echoConsole: true });
  const abortController = new AbortController();
  const stopSignals = ["SIGINT", "SIGTERM"];
  for (const sig of stopSignals) {
    process.on(sig, () => {
      deps.logger.warn("ShiftDaemon", `Received ${sig}; finishing gracefully before writing Morning Brief.`);
      abortController.abort();
    });
  }

  const startMs = Date.now();
  const deadlineMs = startMs + targetHours * 3_600_000;
  let cycle = 0;

  deps.logger.info("ShiftDaemon", `Starting unattended supervisor: targetHours=${targetHours}, intervalMin=${intervalMinutes}, dryRun=${dryRun}`);

  if (deps.checkpointStore.hasPendingRecovery()) {
    deps.logger.recovery("ShiftDaemon", "Found interrupted shift checkpoint on startup; resuming before new cycles.");
    await resumeNightShift({ cwd, dryRun, deps });
  }

  while (!abortController.signal.aborted && Date.now() < deadlineMs) {
    cycle += 1;
    const cycleShiftId = `daemon-${new Date().toISOString().slice(0, 10)}-c${cycle}`;
    deps.logger.info("ShiftDaemon", `Starting heartbeat cycle #${cycle} (${cycleShiftId})`);

    try {
      await startNightShift({ cwd, dryRun, shiftId: cycleShiftId, deps });
    } catch (error) {
      deps.logger.error("ShiftDaemon", `Cycle #${cycle} failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    if (maxCycles > 0 && cycle >= maxCycles) {
      break;
    }

    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      break;
    }
    const sleepMs = Math.min(intervalMinutes * 60_000, remainingMs);
    deps.logger.info("ShiftDaemon", `Cycle #${cycle} complete; sleeping ${Math.round(sleepMs / 1000)}s until next heartbeat.`);
    await sleepWithAbort(sleepMs, abortController.signal);
  }

  const totalMinutes = Math.max(1, Math.round((Date.now() - startMs) / 60_000));
  const durationLabel = `${Math.floor(totalMinutes / 60)}h ${totalMinutes % 60}m`;
  const finalSummary = buildMorningSummary({
    shiftId: `daemon-summary-${new Date().toISOString().slice(0, 10)}`,
    shiftDate: new Date().toISOString().slice(0, 10),
    startedAt: new Date(startMs).toISOString(),
    durationLabel,
    crashRecoveries: deps.checkpointStore.load()?.crashRecoveries ?? 0,
    outcomes: { items: {} }
  });
  await deps.morningBrief.generate(finalSummary);
  deps.logger.info("ShiftDaemon", `Unattended supervisor exited cleanly after ${cycle} cycle(s) (${durationLabel}).`);
}

main().catch((error) => {
  process.stderr.write(`Daemon fatal error: ${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});

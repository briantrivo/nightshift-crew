#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  buildMorningSummary,
  createNightShiftDependencies,
  resumeNightShift,
  startNightShift
} from "./workflow/night-shift-workflow.mjs";

/**
 * Print CLI usage summary.
 */
function printUsage() {
  process.stdout.write(
    [
      "nightshift-crew CLI",
      "",
      "Commands:",
      "  start [--dry-run]   Start a new Night Shift engineering run",
      "  resume [--dry-run]  Resume an interrupted run from state/checkpoint.json",
      "  status              Print current checkpoint and idempotency ledger status",
      "  report              Generate reports/morning-report.md and reports/morning-report.html",
      "  demo-crash          Run the Pull-the-Plug hard-kill crash & recovery drill"
    ].join("\n") + "\n"
  );
}

/**
 * Show current checkpoint and ledger state.
 * @param {string} cwd
 */
function runStatus(cwd) {
  const deps = createNightShiftDependencies({ cwd, echoConsole: false });
  const checkpoint = deps.checkpointStore.load();
  const effects = deps.ledger.loadMap();
  const payload = {
    hasPendingRecovery: deps.checkpointStore.hasPendingRecovery(),
    shiftId: checkpoint?.shiftId ?? null,
    status: checkpoint?.status ?? "none",
    superstep: checkpoint?.checkpoint?.superstep ?? null,
    completedNodes: checkpoint?.checkpoint?.completedNodeIds ?? [],
    nextNodes: checkpoint?.checkpoint?.nextNodeIds ?? [],
    recordedEffectsCount: effects.size
  };
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

/**
 * Generate the Morning Brief from existing shift state or a clean baseline summary.
 * @param {string} cwd
 */
async function runReport(cwd) {
  const deps = createNightShiftDependencies({ cwd, echoConsole: true });
  const checkpoint = deps.checkpointStore.load();
  const outcomesPath = path.join(deps.stateDir, "shift-outcomes.json");
  const outcomes = existsSync(outcomesPath)
    ? JSON.parse(readFileSync(outcomesPath, "utf8"))
    : { startedAt: new Date().toISOString(), items: {} };

  const summary = buildMorningSummary({
    shiftId: checkpoint?.shiftId ?? `shift-${new Date().toISOString().slice(0, 10)}-manual`,
    shiftDate: checkpoint?.shiftDate ?? new Date().toISOString().slice(0, 10),
    startedAt: outcomes.startedAt,
    crashRecoveries: checkpoint?.crashRecoveries ?? 0,
    outcomes
  });

  const result = await deps.morningBrief.generate(summary);
  process.stdout.write(
    `Morning Report written:\n- ${result.markdownPath}\n- ${result.htmlPath}\n- Omega Memory records: ${result.memoryCount}\n`
  );
}

/**
 * Main CLI entrypoint.
 */
async function main() {
  const args = process.argv.slice(2);
  const command = args[0] ?? "status";
  const dryRun = args.includes("--dry-run") || process.env.NIGHTSHIFT_DRY_RUN === "true";
  const cwd = process.cwd();

  if (command === "start") {
    const out = await startNightShift({ cwd, dryRun });
    process.stdout.write(`Shift finished with status=${out.status} supersteps=${out.supersteps}\n`);
    return;
  }

  if (command === "resume") {
    const out = await resumeNightShift({ cwd, dryRun });
    process.stdout.write(`Resume finished with status=${out.status}\n`);
    return;
  }

  if (command === "status") {
    runStatus(cwd);
    return;
  }

  if (command === "report") {
    await runReport(cwd);
    return;
  }

  if (command === "demo-crash") {
    const scriptPath = path.resolve(cwd, "scripts", "pull-the-plug-test.mjs");
    const res = spawnSync(process.execPath, [scriptPath], { cwd, stdio: "inherit" });
    process.exitCode = res.status ?? 1;
    return;
  }

  printUsage();
  process.exitCode = 2;
}

main().catch((error) => {
  process.stderr.write(`CLI error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});

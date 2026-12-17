#!/usr/bin/env node
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const repoRoot = path.resolve(import.meta.dirname, "..");

/**
 * Hard-kill a child process across Windows (`taskkill /F`) and POSIX (`SIGKILL`).
 * @param {import("node:child_process").ChildProcess} child
 */
function hardKillProcess(child) {
  if (!child.pid) {
    return;
  }
  if (process.platform === "win32") {
    const taskkillExe = path.join(process.env.SystemRoot || String.raw`C:\Windows`, "System32", "taskkill.exe");
    spawnSync(taskkillExe, ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  child.kill("SIGKILL");
}

/**
 * Poll until a condition passes or timeout expires.
 * @param {() => boolean} predicate
 * @param {number} timeoutMs
 */
async function waitUntil(predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for mid-shift checkpoint.`);
}

/**
 * Run the reproducible Pull-the-Plug crash & recovery drill.
 * Can be called programmatically by unit tests or executed directly via CLI.
 * @param {object} [options]
 * @param {boolean} [options.quiet]
 * @returns {Promise<{ ok: boolean, shiftId: string, killedAfterSuperstep: number, skippedNodes: string[], totalEffects: number, recoveryLine: string }>}
 */
export async function runPullThePlugDrill(options = {}) {
  const sandboxDir = mkdtempSync(path.join(os.tmpdir(), "nightshift-plug-test-"));
  const stateDir = path.join(sandboxDir, "state");
  const runsDir = path.join(sandboxDir, "runs");
  const reportsDir = path.join(sandboxDir, "reports");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });
  mkdirSync(reportsDir, { recursive: true });

  const childRunnerScript = path.join(sandboxDir, "run-child.mjs");
  const workflowModuleUrl = new URL("../src/workflow/night-shift-workflow.mjs", import.meta.url).href;
  const cliModulePath = path.join(repoRoot, "src", "cli.mjs");

  writeFileSync(
    childRunnerScript,
    [
      `import { createNightShiftDependencies, startNightShift } from ${JSON.stringify(workflowModuleUrl)};`,
      `const deps = createNightShiftDependencies({`,
      `  cwd: ${JSON.stringify(sandboxDir)},`,
      `  stateDir: ${JSON.stringify(stateDir)},`,
      `  runsDir: ${JSON.stringify(runsDir)},`,
      `  reportsDir: ${JSON.stringify(reportsDir)},`,
      `  dryRun: true,`,
      `  echoConsole: true,`,
      `  testRunner: async () => ({ ok: true, output: '12 passed, 0 failed' })`,
      `});`,
      `await startNightShift({`,
      `  cwd: ${JSON.stringify(sandboxDir)},`,
      `  shiftId: 'plug-drill-shift',`,
      `  shiftDate: '2026-12-17',`,
      `  stepDelayMs: 250,`,
      `  deps,`,
      `  seedItems: [`,
      `    { id: 'item-1', source: 'sonarqube', title: 'Fix S3776 complexity', severity: 'CRITICAL', ruleKey: 'javascript:S3776', targetPath: 'src/a.mjs' },`,
      `    { id: 'item-2', source: 'flaky-test', title: 'Stabilize flaky retry', severity: 'MAJOR', ruleKey: 'flaky-test', targetPath: 'test/b.test.mjs' }`,
      `  ]`,
      `});`
    ].join("\n"),
    "utf8"
  );

  try {
    const child = spawn(process.execPath, [childRunnerScript], {
      cwd: sandboxDir,
      stdio: ["ignore", "pipe", "pipe"]
    });

    const checkpointFile = path.join(stateDir, "checkpoint.json");
    let killedSnapshot = null;

    await waitUntil(() => {
      if (!existsSync(checkpointFile)) {
        return false;
      }
      try {
        const parsed = JSON.parse(readFileSync(checkpointFile, "utf8"));
        if (Number(parsed?.checkpoint?.superstep ?? -1) >= 2 && parsed.status === "running") {
          killedSnapshot = parsed;
          return true;
        }
        return false;
      } catch {
        return false;
      }
    });

    hardKillProcess(child);
    await new Promise((resolve) => child.once("close", resolve));

    assert.ok(killedSnapshot, "Expected checkpoint snapshot before hard kill.");
    assert.equal(killedSnapshot.status, "running");

    const preKillEffects = readFileSync(path.join(stateDir, "effects.jsonl"), "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));

    const resumeResult = spawnSync(process.execPath, [cliModulePath, "resume", "--dry-run"], {
      cwd: sandboxDir,
      env: { ...process.env, NIGHTSHIFT_DRY_RUN: "true" },
      encoding: "utf8"
    });

    assert.equal(resumeResult.status, 0, `Resume failed: ${resumeResult.stderr}`);

    const finalCheckpoint = JSON.parse(readFileSync(checkpointFile, "utf8"));
    assert.equal(finalCheckpoint.status, "completed", "Expected resumed shift to reach completed status.");
    assert.equal(finalCheckpoint.crashRecoveries, 1, "Expected crashRecoveries counter to increment to 1.");

    const logContent = readFileSync(path.join(runsDir, "night-shift.log"), "utf8");
    const recoveryLine = logContent
      .split(/\r?\n/)
      .find((line) => line.includes("[RECOVERY]")) ?? "";
    assert.ok(recoveryLine.includes("[RECOVERY]"), "Expected [RECOVERY] entry in runs/night-shift.log.");

    const postEffects = readFileSync(path.join(stateDir, "effects.jsonl"), "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const uniqueKeys = new Set(postEffects.map((entry) => entry.key));
    assert.equal(postEffects.length, uniqueKeys.size, "Expected 0 duplicate side-effect keys in effects.jsonl.");
    assert.ok(postEffects.length > preKillEffects.length, "Expected resumed run to complete remaining effects.");

    const reportExists = existsSync(path.join(reportsDir, "morning-report.html")) &&
      existsSync(path.join(reportsDir, "morning-report.md"));
    assert.ok(reportExists, "Expected Morning Report artifacts after recovery.");

    const result = {
      ok: true,
      shiftId: finalCheckpoint.shiftId,
      killedAfterSuperstep: killedSnapshot.checkpoint.superstep,
      skippedNodes: killedSnapshot.checkpoint.completedNodeIds,
      totalEffects: postEffects.length,
      recoveryLine
    };

    if (!options.quiet) {
      process.stdout.write(
        [
          "=== PULL-THE-PLUG CRASH RECOVERY VERIFIED ===",
          `Shift ID: ${result.shiftId}`,
          `Hard-killed after superstep: ${result.killedAfterSuperstep}`,
          `Skipped completed nodes on resume: ${result.skippedNodes.join(", ")}`,
          `Total idempotent effects (0 duplicates): ${result.totalEffects}`,
          `Recovery log: ${result.recoveryLine}`,
          "============================================="
        ].join("\n") + "\n"
      );
    }

    return result;
  } finally {
    rmSync(sandboxDir, { recursive: true, force: true });
  }
}

const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isDirectExecution) {
  runPullThePlugDrill().catch((error) => {
    process.stderr.write(`Pull-the-plug test failed: ${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  });
}

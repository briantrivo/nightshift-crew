import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createNightShiftDependencies,
  startNightShift
} from "../src/workflow/night-shift-workflow.mjs";
import { runPullThePlugDrill } from "../scripts/pull-the-plug-test.mjs";
import { collectCycleOutcomes, loadDotEnvIfPresent, readNumericFlag, runShiftSupervisor } from "../scripts/run-6h-shift.mjs";

test("Omega workflow runs closed-loop remediation, retries failed SonarQube gate, and writes Morning Report", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ns-wf-"));
  const stateDir = path.join(dir, "state");
  const runsDir = path.join(dir, "runs");
  const reportsDir = path.join(dir, "reports");

  let gateCalls = 0;
  const mockSonar = {
    fetchOpenIssues: async () => ({ ok: true, configured: true, total: 0, issues: [] }),
    fetchQualityGateStatus: async () => {
      gateCalls += 1;
      if (gateCalls === 1) {
        return {
          ok: true,
          configured: true,
          status: "ERROR",
          passed: false,
          conditions: [{ metricKey: "cognitive_complexity", status: "ERROR", actualValue: "18", errorThreshold: "15" }]
        };
      }
      return { ok: true, configured: true, status: "OK", passed: true, conditions: [] };
    }
  };

  try {
    const deps = createNightShiftDependencies({
      cwd: dir,
      stateDir,
      runsDir,
      reportsDir,
      dryRun: true,
      echoConsole: false,
      sonarClient: mockSonar,
      testRunner: async () => ({ ok: true, output: "all passed" })
    });

    const out = await startNightShift({
      cwd: dir,
      shiftId: "test-closed-loop",
      shiftDate: "2026-12-17",
      deps,
      seedItems: [
        {
          id: "item-loop",
          source: "sonarqube",
          title: "Refactor complex helper",
          severity: "CRITICAL",
          ruleKey: "javascript:S3776",
          targetPath: "src/helper.mjs"
        }
      ]
    });

    assert.equal(out.status, "succeeded");
    assert.equal(gateCalls, 2);
    assert.equal(existsSync(path.join(reportsDir, "morning-report.md")), true);
    assert.equal(existsSync(path.join(reportsDir, "morning-report.html")), true);
    assert.equal(existsSync(path.join(stateDir, "omega-memory.json")), true);

    const html = readFileSync(path.join(reportsDir, "morning-report.html"), "utf8");
    assert.ok(html.includes("TL;DR Coffee Bar"));
    assert.ok(html.includes("Honest Hall of Shame"));
    assert.ok(html.includes("Draft PRs Ready for 1-Click Approval"));
    assert.ok(html.includes("SonarQube Quality Gate Delta"));
    assert.ok(html.includes("6-Panel Shift Diary"));
    assert.equal(html.includes("https://cdn."), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Pull-the-Plug drill survives hard kill mid-shift and resumes with zero duplicate effects", async () => {
  const result = await runPullThePlugDrill({ quiet: true });
  assert.equal(result.ok, true);
  assert.ok(result.killedAfterSuperstep >= 2);
  assert.ok(result.skippedNodes.length >= 2);
  assert.ok(result.recoveryLine.includes("[RECOVERY]"));
});

test("6h shift supervisor loads env, aggregates cycle outcomes, and writes summary report", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ns-sup-"));
  const stateDir = path.join(dir, "state");
  const runsDir = path.join(dir, "runs");
  const reportsDir = path.join(dir, "reports");
  writeFileSync(path.join(dir, ".env"), "NIGHTSHIFT_TEST_ENV=loaded_from_test\n", "utf8");

  try {
    loadDotEnvIfPresent(path.join(dir, "missing-subdir"));
    loadDotEnvIfPresent(dir);
    assert.equal(process.env.NIGHTSHIFT_TEST_ENV, "loaded_from_test");
    assert.equal(readNumericFlag([], "--hours", 7), 7);
    assert.equal(readNumericFlag(["--hours", "bad"], "--hours", 7), 7);
    assert.equal(readNumericFlag(["--hours", "4.5"], "--hours", 7), 4.5);

    const deps = createNightShiftDependencies({
      cwd: dir,
      stateDir,
      runsDir,
      reportsDir,
      dryRun: true,
      echoConsole: false,
      sonarClient: {
        fetchOpenIssues: async () => ({ ok: true, configured: true, total: 0, issues: [] }),
        fetchQualityGateStatus: async () => ({ ok: true, configured: true, status: "OK", passed: true, conditions: [] })
      },
      testRunner: async () => ({ ok: true, output: "all passed" })
    });

    const summary = await runShiftSupervisor({
      argv: ["--hours", "0.01", "--interval-min", "0.01", "--max-cycles", "2", "--dry-run"],
      cwd: dir,
      deps
    });

    assert.equal(summary.cycles, 2);
    assert.ok(summary.attemptedCount >= 2);
    assert.equal(summary.fixedCount, summary.attemptedCount);

    const collected = {};
    collectCycleOutcomes(stateDir, "extra", collected);
    assert.ok(Object.keys(collected).length >= 1);

    const reportMd = readFileSync(path.join(reportsDir, "morning-report.md"), "utf8");
    assert.ok(reportMd.includes(`${summary.attemptedCount} Attempted | ${summary.fixedCount} Fixed`));
  } finally {
    delete process.env.NIGHTSHIFT_TEST_ENV;
    rmSync(dir, { recursive: true, force: true });
  }
});

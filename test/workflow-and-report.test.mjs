import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createNightShiftDependencies,
  startNightShift
} from "../src/workflow/night-shift-workflow.mjs";
import { runPullThePlugDrill } from "../scripts/pull-the-plug-test.mjs";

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

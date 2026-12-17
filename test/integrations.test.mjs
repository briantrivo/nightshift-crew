import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { QualityGatekeeper, resolveNpmCommand } from "../src/agents/quality-gatekeeper.mjs";
import { SonarQubeClient, parseIssuesPayload, parseQualityGatePayload } from "../src/integrations/sonarqube-client.mjs";
import { TirionBridge, buildTirionArgs, hashPrompt } from "../src/integrations/tirion-bridge.mjs";
import { GitHubClient, parseGitNumstat } from "../src/integrations/github-client.mjs";

test("SonarQubeClient parses issues and quality gate payloads cleanly", async () => {
  const parsedGate = parseQualityGatePayload({
    projectStatus: {
      status: "OK",
      conditions: [{ metricKey: "new_bugs", status: "OK", actualValue: "0", errorThreshold: "0" }]
    }
  });
  assert.equal(parsedGate.passed, true);

  const parsedIssues = parseIssuesPayload({
    total: 1,
    issues: [{ key: "AX1", rule: "javascript:S3776", severity: "CRITICAL", component: "proj:src/cli.mjs", line: 42, message: "Reduce complexity" }]
  });
  assert.equal(parsedIssues.total, 1);
  assert.equal(parsedIssues.issues[0].rule, "javascript:S3776");

  const mockClient = new SonarQubeClient({
    token: "mock-token-for-unit-test",
    projectKey: "briantrivo_nightshift-crew",
    fetchFn: async (url) => ({
      ok: true,
      status: 200,
      json: async () => url.includes("qualitygates")
        ? { projectStatus: { status: "ERROR", conditions: [{ metricKey: "new_code_smells", status: "ERROR", actualValue: "2", errorThreshold: "0" }] } }
        : { total: 1, issues: [{ key: "I1", rule: "javascript:S1481", severity: "MINOR", component: "p:src/a.mjs", message: "Unused var" }] }
    })
  });

  const issuesRes = await mockClient.fetchOpenIssues();
  assert.equal(issuesRes.ok, true);
  assert.equal(issuesRes.issues.length, 1);

  const gateRes = await mockClient.fetchQualityGateStatus();
  assert.equal(gateRes.ok, true);
  assert.equal(gateRes.passed, false);
  assert.equal(gateRes.conditions[0].metricKey, "new_code_smells");

  const fallbackClient = new SonarQubeClient({
    token: "mock-token-for-unit-test",
    projectKey: "briantrivo_nightshift-crew",
    fetchFn: async (url) => {
      if (url.includes("branch=nightshift")) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ projectStatus: { status: "OK", conditions: [] } })
      };
    }
  });
  const fallbackGate = await fallbackClient.fetchQualityGateStatus({ branch: "nightshift/2026-12-17/item-1" });
  assert.equal(fallbackGate.ok, true);
  assert.equal(fallbackGate.passed, true);
});

test("TirionBridge uses verified headless CLI flags, hashes prompts, and bounds retries <= 2", async () => {
  const args = buildTirionArgs({ cwd: "/repo", timeoutSec: 90 });
  assert.ok(args.includes("--prompt"));
  assert.ok(args.includes("-"));
  assert.ok(args.includes("result-json"));
  assert.ok(args.includes("--ephemeral"));

  let calls = 0;
  let capturedInput = null;
  const bridge = new TirionBridge({
    binaryPath: "tirion",
    maxRetries: 2,
    dryRun: false,
    subagentRunner: {
      run: async (input) => {
        calls += 1;
        capturedInput = input;
        if (calls < 2) {
          return { status: "failed", exitCode: 75, durationMs: 25, stdout: "", stderr: "transient" };
        }
        return { status: "succeeded", exitCode: 0, durationMs: 40, stdout: JSON.stringify({ result: "Patched clean" }), stderr: "" };
      }
    }
  });

  const prompt = "Fix unused variable in src/cli.mjs";
  const res = await bridge.runFix({ taskId: "task-1", prompt, cwd: "/repo" });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 2);
  assert.equal(res.promptSha256, hashPrompt(prompt));
  assert.equal(res.answer, "Patched clean");
  assert.equal(capturedInput.stdin, prompt);
});

test("GitHubClient parses numstat and enforces isolated branch on Draft PR creation", () => {
  const stats = parseGitNumstat("12\t4\tsrc/a.mjs\n5\t0\ttest/a.test.mjs");
  assert.equal(stats.length, 2);
  assert.equal(stats[0].additions, 12);
  assert.equal(stats[0].deletions, 4);

  const gh = new GitHubClient({
    dryRun: false,
    execFn: (cmd, args) => {
      if (cmd === "gh" && args[0] === "pr") {
        return "https://github.com/briantrivo/nightshift-crew/pull/99";
      }
      return "";
    }
  });

  const blockedPr = gh.createDraftPr({ branchName: "main", title: "Bad", body: "Nope" });
  assert.equal(blockedPr.ok, false);

  const validPr = gh.createDraftPr({
    branchName: "nightshift/2026-12-17/fix-1",
    title: "Fix 1",
    body: "Autonomous fix"
  });
  assert.equal(validPr.ok, true);
  assert.equal(validPr.draftUrl, "https://github.com/briantrivo/nightshift-crew/pull/99");
});

test("QualityGatekeeper resolves bundled npm-cli safely on Windows and executes real test scripts", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ns-gk-"));
  try {
    const missingResolved = resolveNpmCommand(path.join(dir, "missing", "node.exe"));
    assert.deepEqual(missingResolved, { command: "npm", args: ["test"] });

    const fakeBinDir = path.join(dir, "fake-node");
    const fakeNpmDir = path.join(fakeBinDir, "node_modules", "npm", "bin");
    mkdirSync(fakeNpmDir, { recursive: true });
    const fakeNpmCli = path.join(fakeNpmDir, "npm-cli.js");
    writeFileSync(fakeNpmCli, "", "utf8");
    const fakeNode = path.join(fakeBinDir, "node.exe");
    const bundledResolved = resolveNpmCommand(fakeNode);
    assert.deepEqual(bundledResolved, { command: fakeNode, args: [fakeNpmCli, "test"] });

    const tinyPkgDir = path.join(dir, "tiny-pkg");
    mkdirSync(tinyPkgDir, { recursive: true });
    writeFileSync(
      path.join(tinyPkgDir, "package.json"),
      JSON.stringify({ name: "tiny", version: "1.0.0", scripts: { test: "node -e \"console.log('ok')\"" } }),
      "utf8"
    );
    const gk = new QualityGatekeeper({ sonarClient: null, githubClient: null });
    const passRes = await gk.verifyTests(tinyPkgDir);
    assert.equal(passRes.ok, true);
    assert.ok(passRes.output.includes("ok"));

    writeFileSync(
      path.join(tinyPkgDir, "package.json"),
      JSON.stringify({ name: "tiny", version: "1.0.0", scripts: { test: "node -e \"process.exit(1)\"" } }),
      "utf8"
    );
    const failRes = await gk.verifyTests(tinyPkgDir);
    assert.equal(failRes.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

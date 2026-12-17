import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/**
 * Resolve `npm` safely without `shell: true` so Windows Node 22/24 does not fail with `EINVAL` on `.cmd`.
 * @param {string} [execPath]
 * @returns {{ command: string, args: string[] }}
 */
export function resolveNpmCommand(execPath = process.execPath) {
  const bundledNpmCli = path.join(path.dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (existsSync(bundledNpmCli)) {
    return { command: execPath, args: [bundledNpmCli, "test"] };
  }
  return { command: "npm", args: ["test"] };
}

/**
 * Default local test runner executing `npm test` safely via `execFileSync`.
 * @param {string} cwd
 * @returns {{ ok: boolean, output: string }}
 */
function defaultTestRunner(cwd) {
  const { command, args } = resolveNpmCommand();
  try {
    const stdout = execFileSync(command, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    });
    return { ok: true, output: stdout };
  } catch (error) {
    const stderr = error?.stderr ? String(error.stderr) : "";
    const stdout = error?.stdout ? String(error.stdout) : "";
    return {
      ok: false,
      output: `${stdout}\n${stderr}`.trim() || (error instanceof Error ? error.message : String(error))
    };
  }
}

/**
 * Format SonarQube gate conditions into actionable remediation feedback for Tirion.
 * @param {Record<string, unknown>} gateResult
 * @returns {string}
 */
export function formatGateFeedback(gateResult) {
  if (!gateResult.configured) {
    return "SonarQube Cloud token is not configured locally; relying on local test gate.";
  }
  const failing = (gateResult.conditions ?? []).filter((cond) => cond.status !== "OK");
  if (failing.length === 0) {
    return `SonarQube gate status=${gateResult.status}`;
  }
  return failing
    .map((cond) => `${cond.metricKey}: status=${cond.status} actual=${cond.actualValue} threshold=${cond.errorThreshold}`)
    .join("; ");
}

/**
 * QualityGatekeeper Agent: verifies local tests and SonarQube Cloud quality gate,
 * feeding failing rule/gate details back to FixerSupervisor or rolling back cleanly.
 */
export class QualityGatekeeper {
  /**
   * @param {object} options
   * @param {import("../integrations/sonarqube-client.mjs").SonarQubeClient} options.sonarClient
   * @param {import("../integrations/github-client.mjs").GitHubClient} options.githubClient
   * @param {import("../logging/shift-logger.mjs").ShiftLogger} [options.logger]
   * @param {(cwd: string) => Promise<{ ok: boolean, output: string }> | { ok: boolean, output: string }} [options.testRunner]
   * @param {boolean} [options.requireRemoteGate]
   */
  constructor(options) {
    this.sonarClient = options.sonarClient;
    this.githubClient = options.githubClient;
    this.logger = options.logger;
    this.testRunner = options.testRunner ?? defaultTestRunner;
    this.requireRemoteGate = options.requireRemoteGate ?? false;
  }

  /**
   * Run local unit/integration tests for the current working directory.
   * @param {string} [cwd]
   * @returns {Promise<{ ok: boolean, output: string }>}
   */
  async verifyTests(cwd = process.cwd()) {
    const result = await this.testRunner(cwd);
    this.logger?.info("QualityGatekeeper", `Test suite ${result.ok ? "PASSED" : "FAILED"}`);
    return result;
  }

  /**
   * Verify SonarQube Cloud quality gate status; roll back changes if gate fails.
   * @param {object} [options]
   * @param {string} [options.branch]
   * @param {boolean} [options.rollbackOnFail]
   * @returns {Promise<{ ok: boolean, status: string, configured: boolean, rolledBack: boolean, feedback: string }>}
   */
  async verifySonarGate(options = {}) {
    const gate = await this.sonarClient.fetchQualityGateStatus({ branch: options.branch });
    if (!gate.configured && !this.requireRemoteGate) {
      return {
        ok: true,
        status: "LOCAL_PASS_REMOTE_SKIPPED",
        configured: false,
        rolledBack: false,
        feedback: formatGateFeedback(gate)
      };
    }

    if (gate.ok && gate.passed) {
      return {
        ok: true,
        status: gate.status,
        configured: gate.configured,
        rolledBack: false,
        feedback: "SonarQube Cloud quality gate PASSED."
      };
    }

    let rolledBack = false;
    if (options.rollbackOnFail !== false) {
      const rb = this.githubClient.rollbackChanges();
      rolledBack = rb.rolledBack;
    }

    const feedback = formatGateFeedback(gate);
    this.logger?.warn("QualityGatekeeper", `SonarQube gate failed (${gate.status})`, {
      status: gate.status,
      rolledBack,
      feedback
    });
    return {
      ok: false,
      status: gate.status,
      configured: gate.configured,
      rolledBack,
      feedback
    };
  }
}

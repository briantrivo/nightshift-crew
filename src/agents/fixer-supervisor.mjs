import {
  buildNightShiftBranchName,
  validateDiffBudget
} from "../workflow/safety-guardrails.mjs";

/**
 * Build a structured remediation prompt for headless `tirion --prompt`.
 * @param {Record<string, unknown>} item
 * @param {string} branchName
 * @param {string} [feedback]
 * @returns {string}
 */
export function buildTirionRemediationPrompt(item, branchName, feedback = "") {
  const lines = [
    `Night Shift Autonomous Fix Task: ${item.id}`,
    `Branch: ${branchName}`,
    `Source: ${item.source ?? "unknown"} | Severity: ${item.severity ?? "MAJOR"}`,
    `Target Path: ${item.targetPath ?? "src/"}`,
    item.line ? `Line: ${item.line}` : null,
    item.ruleKey ? `Rule/Key: ${item.ruleKey}` : null,
    `Objective: ${item.title}`,
    "Constraints:",
    "- Keep diff <= 5 files and <= 250 lines.",
    "- Never touch .env*, .github/workflows, or lockfiles.",
    "- Preserve existing tests and add/update tests for the fix."
  ].filter(Boolean);

  if (feedback.trim().length > 0) {
    lines.push("", "Previous Gate Feedback to Resolve:", feedback.trim());
  }
  return lines.join("\n");
}

/**
 * FixerSupervisor Agent: isolates work on a `nightshift/<date>/<task>` branch,
 * delegates code edits to `tirion --prompt` via Omega's subagent runner,
 * and enforces diff-budget safety guardrails.
 */
export class FixerSupervisor {
  /**
   * @param {object} options
   * @param {import("../integrations/tirion-bridge.mjs").TirionBridge} options.tirionBridge
   * @param {import("../integrations/github-client.mjs").GitHubClient} options.githubClient
   * @param {import("../logging/shift-logger.mjs").ShiftLogger} [options.logger]
   */
  constructor(options) {
    this.tirionBridge = options.tirionBridge;
    this.githubClient = options.githubClient;
    this.logger = options.logger;
  }

  /**
   * Execute a single bounded remediation pass on an isolated Night Shift branch.
   * @param {object} params
   * @param {Record<string, unknown>} params.item
   * @param {string} params.shiftDate
   * @param {string} [params.feedback]
   * @param {string} [params.cwd]
   * @returns {Promise<Record<string, unknown>>}
   */
  async applyFix(params) {
    const branchName = buildNightShiftBranchName(params.shiftDate, String(params.item.id));
    const branchResult = this.githubClient.ensureIsolatedBranch(branchName);
    if (!branchResult.ok) {
      return {
        ok: false,
        itemId: params.item.id,
        branchName,
        error: branchResult.error ?? "Failed to isolate branch."
      };
    }

    const prompt = buildTirionRemediationPrompt(params.item, branchName, params.feedback);
    const tirionResult = await this.tirionBridge.runFix({
      taskId: String(params.item.id),
      prompt,
      cwd: params.cwd
    });

    if (!tirionResult.ok) {
      this.githubClient.rollbackChanges();
      return {
        ok: false,
        itemId: params.item.id,
        branchName,
        promptSha256: tirionResult.promptSha256,
        durationMs: tirionResult.durationMs,
        error: tirionResult.error ?? "Tirion fix failed."
      };
    }

    const diffFiles = this.githubClient.getWorkingDiffSummary();
    const diffVerdict = validateDiffBudget({ files: diffFiles });
    if (!diffVerdict.allowed) {
      this.githubClient.rollbackChanges();
      this.logger?.warn("FixerSupervisor", `Safety guardrail rollback for ${params.item.id}`, {
        violations: diffVerdict.violations
      });
      return {
        ok: false,
        itemId: params.item.id,
        branchName,
        promptSha256: tirionResult.promptSha256,
        durationMs: tirionResult.durationMs,
        guardrailViolations: diffVerdict.violations,
        error: `Safety guardrail blocked patch: ${diffVerdict.violations.join("; ")}`
      };
    }

    return {
      ok: true,
      itemId: params.item.id,
      branchName,
      promptSha256: tirionResult.promptSha256,
      attempts: tirionResult.attempts,
      durationMs: tirionResult.durationMs,
      answer: tirionResult.answer,
      diffSummary: {
        totalFiles: diffVerdict.totalFiles,
        totalLines: diffVerdict.totalLines,
        files: diffFiles
      }
    };
  }
}

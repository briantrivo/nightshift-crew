/**
 * ShiftScout Agent: discovers open SonarQube issues, flaky tests,
 * and labeled GitHub issues, returning a prioritized Night Shift work queue.
 */

const SEVERITY_WEIGHT = {
  BLOCKER: 5,
  CRITICAL: 4,
  MAJOR: 3,
  MINOR: 2,
  INFO: 1
};

/**
 * Rank work items from highest severity/priority downward.
 * @param {Array<Record<string, unknown>>} items
 * @returns {Array<Record<string, unknown>>}
 */
export function prioritizeWorkItems(items) {
  return [...items].sort((a, b) => {
    const scoreA = SEVERITY_WEIGHT[String(a.severity ?? "MAJOR").toUpperCase()] ?? 2;
    const scoreB = SEVERITY_WEIGHT[String(b.severity ?? "MAJOR").toUpperCase()] ?? 2;
    if (scoreB !== scoreA) {
      return scoreB - scoreA;
    }
    return String(a.id).localeCompare(String(b.id));
  });
}

/**
 * Convert a SonarQube issue into a normalized Night Shift work item.
 * @param {Record<string, unknown>} issue
 * @param {number} index
 * @returns {Record<string, unknown>}
 */
function fromSonarIssue(issue, index) {
  const rawPath = String(issue.component ?? "").split(":").pop() ?? "src/";
  return {
    id: `sonar-${issue.key || index + 1}`,
    source: "sonarqube",
    title: String(issue.message || `Resolve ${issue.rule || "SonarQube issue"}`),
    severity: String(issue.severity || "MAJOR"),
    ruleKey: String(issue.rule || "javascript:S3776"),
    targetPath: rawPath,
    line: issue.line ?? null
  };
}

/**
 * Convert a GitHub issue into a normalized Night Shift work item.
 * @param {Record<string, unknown>} issue
 * @returns {Record<string, unknown>}
 */
function fromGitHubIssue(issue) {
  return {
    id: `gh-${issue.number}`,
    source: "github",
    title: String(issue.title || `GitHub Issue #${issue.number}`),
    severity: "MAJOR",
    ruleKey: "github-issue",
    targetPath: "src/",
    url: issue.url ?? null
  };
}

/**
 * Scout agent responsible for discovering and prioritizing overnight remediation tasks.
 */
export class ShiftScout {
  /**
   * @param {object} [options]
   * @param {import("../integrations/sonarqube-client.mjs").SonarQubeClient} [options.sonarClient]
   * @param {import("../integrations/github-client.mjs").GitHubClient} [options.githubClient]
   * @param {import("../logging/shift-logger.mjs").ShiftLogger} [options.logger]
   */
  constructor(options = {}) {
    this.sonarClient = options.sonarClient;
    this.githubClient = options.githubClient;
    this.logger = options.logger;
  }

  /**
   * Discover work items from SonarQube Cloud, GitHub Issues, and optional local flaky-test signals.
   * @param {object} [options]
   * @param {Array<Record<string, unknown>>} [options.seedItems] - Optional explicit queue items.
   * @param {Array<Record<string, unknown>>} [options.flakyTests] - Optional flaky test findings.
   * @param {number} [options.maxItems]
   * @returns {Promise<{ items: Array<Record<string, unknown>>, sources: Record<string, number> }>}
   */
  async discover(options = {}) {
    const discovered = [];
    const sources = { seed: 0, sonarqube: 0, github: 0, flakyTests: 0 };

    if (Array.isArray(options.seedItems)) {
      for (const item of options.seedItems) {
        discovered.push(item);
        sources.seed += 1;
      }
    }

    if (this.sonarClient) {
      const sonarRes = await this.sonarClient.fetchOpenIssues({ pageSize: 10 });
      if (sonarRes.ok) {
        sonarRes.issues.forEach((issue, idx) => {
          discovered.push(fromSonarIssue(issue, idx));
          sources.sonarqube += 1;
        });
      }
    }

    if (this.githubClient) {
      const ghRes = this.githubClient.listOpenIssues({ label: "nightshift", limit: 10 });
      if (ghRes.ok) {
        for (const issue of ghRes.issues) {
          discovered.push(fromGitHubIssue(issue));
          sources.github += 1;
        }
      }
    }

    if (Array.isArray(options.flakyTests)) {
      for (const testCase of options.flakyTests) {
        discovered.push({
          id: `flaky-${testCase.id}`,
          source: "flaky-test",
          title: String(testCase.title ?? `Stabilize flaky test ${testCase.file ?? ""}`),
          severity: "CRITICAL",
          ruleKey: "flaky-test",
          targetPath: String(testCase.file ?? "test/")
        });
        sources.flakyTests += 1;
      }
    }

    const maxItems = options.maxItems ?? 10;
    const items = prioritizeWorkItems(discovered).slice(0, maxItems);
    this.logger?.info("ShiftScout", `Discovered ${items.length} work item(s)`, { sources });
    return { items, sources };
  }
}

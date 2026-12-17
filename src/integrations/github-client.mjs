import { execFileSync } from "node:child_process";
import { validateTargetBranch } from "../workflow/safety-guardrails.mjs";

/**
 * Default command runner using `execFileSync` (no shell interpolation).
 * @param {string} command
 * @param {string[]} args
 * @param {string} cwd
 * @returns {string}
 */
function defaultExec(command, args, cwd) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

/**
 * Parse `git diff --numstat` output into file change stats.
 * @param {string} numstatOutput
 * @returns {Array<{ path: string, additions: number, deletions: number }>}
 */
export function parseGitNumstat(numstatOutput) {
  const lines = String(numstatOutput ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  return lines.map((line) => {
    const [addRaw, delRaw, ...pathParts] = line.split("\t");
    const additions = addRaw === "-" ? 0 : Number.parseInt(addRaw, 10) || 0;
    const deletions = delRaw === "-" ? 0 : Number.parseInt(delRaw, 10) || 0;
    return {
      path: pathParts.join("\t"),
      additions,
      deletions
    };
  });
}

/**
 * Git + GitHub CLI integration enforcing isolated branches and Draft PR creation.
 */
export class GitHubClient {
  /**
   * @param {object} [options]
   * @param {string} [options.cwd]
   * @param {boolean} [options.dryRun]
   * @param {(command: string, args: string[], cwd: string) => string} [options.execFn]
   */
  constructor(options = {}) {
    this.cwd = options.cwd ?? process.cwd();
    this.dryRun = options.dryRun ?? process.env.NIGHTSHIFT_DRY_RUN === "true";
    this.execFn = options.execFn ?? defaultExec;
  }

  /**
   * List open GitHub issues via `gh issue list` (returns empty list cleanly if offline/unconfigured).
   * @param {object} [options]
   * @param {string} [options.label]
   * @param {number} [options.limit]
   * @returns {{ ok: boolean, issues: Array<Record<string, unknown>>, error?: string }}
   */
  listOpenIssues(options = {}) {
    const args = [
      "issue",
      "list",
      "--state",
      "open",
      "--limit",
      String(options.limit ?? 10),
      "--json",
      "number,title,labels,url"
    ];
    if (options.label) {
      args.push("--label", options.label);
    }
    try {
      const raw = this.execFn("gh", args, this.cwd);
      const parsed = raw ? JSON.parse(raw) : [];
      return { ok: true, issues: Array.isArray(parsed) ? parsed : [] };
    } catch (error) {
      return {
        ok: false,
        issues: [],
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }

  /**
   * Create or switch to an isolated `nightshift/<date>/<task>` branch (never `main`).
   * @param {string} branchName
   * @returns {{ ok: boolean, branchName: string, error?: string }}
   */
  ensureIsolatedBranch(branchName) {
    const verdict = validateTargetBranch(branchName);
    if (!verdict.allowed) {
      return { ok: false, branchName, error: verdict.reason };
    }
    if (this.dryRun) {
      return { ok: true, branchName };
    }
    try {
      this.execFn("git", ["checkout", "-B", branchName], this.cwd);
      return { ok: true, branchName };
    } catch (error) {
      return {
        ok: false,
        branchName,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }

  /**
   * Inspect working tree diff statistics compared to HEAD.
   * @returns {Array<{ path: string, additions: number, deletions: number }>}
   */
  getWorkingDiffSummary() {
    if (this.dryRun) {
      return [];
    }
    try {
      const raw = this.execFn("git", ["diff", "--numstat", "HEAD"], this.cwd);
      return parseGitNumstat(raw);
    } catch {
      return [];
    }
  }

  /**
   * Cleanly restore tracked files and drop untracked changes on gate failure.
   * @returns {{ rolledBack: boolean, error?: string }}
   */
  rollbackChanges() {
    if (this.dryRun) {
      return { rolledBack: true };
    }
    try {
      this.execFn("git", ["checkout", "--", "."], this.cwd);
      return { rolledBack: true };
    } catch (error) {
      return {
        rolledBack: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }

  /**
   * Open a Draft Pull Request for an isolated Night Shift branch (never auto-merges).
   * @param {object} params
   * @param {string} params.branchName
   * @param {string} params.title
   * @param {string} params.body
   * @param {string} [params.baseBranch]
   * @returns {{ ok: boolean, draftUrl?: string, dryRun?: boolean, error?: string }}
   */
  createDraftPr(params) {
    const verdict = validateTargetBranch(params.branchName);
    if (!verdict.allowed) {
      return { ok: false, error: verdict.reason };
    }
    if (this.dryRun) {
      return {
        ok: true,
        dryRun: true,
        draftUrl: `https://github.com/briantrivo/nightshift-crew/pull/draft-${encodeURIComponent(params.branchName)}`
      };
    }
    try {
      this.execFn("git", ["push", "-u", "origin", params.branchName], this.cwd);
      const url = this.execFn(
        "gh",
        [
          "pr",
          "create",
          "--draft",
          "--base",
          params.baseBranch ?? "main",
          "--head",
          params.branchName,
          "--title",
          params.title,
          "--body",
          params.body
        ],
        this.cwd
      );
      return { ok: true, draftUrl: url };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }
}

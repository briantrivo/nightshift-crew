/**
 * Safety guardrails enforcing branch isolation, diff caps, and protected paths
 * so autonomous Night Shift runs remain safe for real engineering teams.
 */

export const DEFAULT_MAX_FILES_CHANGED = 5;
export const DEFAULT_MAX_LINES_CHANGED = 250;

const PROTECTED_BRANCH_NAMES = new Set(["main", "master", "production", "prod"]);

const BLOCKED_PATH_PATTERNS = [
  /^\.env($|\.)/i,
  /(^|\/)\.env($|\.)/i,
  /^\.github\/workflows(\/|$)/i,
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb)$/i,
  /(^|\/)id_rsa(\.pub)?$/i,
  /\.(pem|key|p12|pfx)$/i
];

/**
 * Sanitize a date or task identifier into a valid git branch segment.
 * @param {string} value
 * @returns {string}
 */
function sanitizeBranchSegment(value) {
  const normalized = String(value)
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, "-");
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized[start] === "-") {
    start += 1;
  }
  while (end > start && normalized[end - 1] === "-") {
    end -= 1;
  }
  return normalized.slice(start, end) || "task";
}

/**
 * Build the deterministic isolated branch name `nightshift/<YYYY-MM-DD>/<task>`.
 * @param {string} dateStr
 * @param {string} taskId
 * @returns {string}
 */
export function buildNightShiftBranchName(dateStr, taskId) {
  const safeDate = sanitizeBranchSegment(dateStr);
  const safeTask = sanitizeBranchSegment(taskId);
  return `nightshift/${safeDate}/${safeTask}`;
}

/**
 * Validate that the target branch is an isolated Night Shift branch and never `main`/`master`.
 * @param {string} branchName
 * @returns {{ allowed: boolean, reason?: string }}
 */
export function validateTargetBranch(branchName) {
  if (typeof branchName !== "string" || branchName.trim().length === 0) {
    return { allowed: false, reason: "Target branch name must be a non-empty string." };
  }
  const normalized = branchName.trim();
  if (PROTECTED_BRANCH_NAMES.has(normalized.toLowerCase())) {
    return { allowed: false, reason: `Direct operations on protected branch '${normalized}' are forbidden.` };
  }
  if (!/^nightshift\/[0-9]{4}-[0-9]{2}-[0-9]{2}\/[a-z0-9._-]+$/.test(normalized)) {
    return {
      allowed: false,
      reason: `Branch '${normalized}' violates required pattern 'nightshift/<YYYY-MM-DD>/<task>'.`
    };
  }
  return { allowed: true };
}

/**
 * Check whether a file path is blocked from autonomous modification.
 * @param {string} filePath
 * @returns {boolean}
 */
export function isBlockedPath(filePath) {
  const normalized = String(filePath).replaceAll("\\", "/").replace(/^\.\//, "");
  return BLOCKED_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

/**
 * Validate a proposed patch summary against diff budget and blocked path rules.
 * @param {object} diffSummary
 * @param {Array<{ path: string, additions?: number, deletions?: number }>} diffSummary.files
 * @param {object} [limits]
 * @param {number} [limits.maxFiles]
 * @param {number} [limits.maxLines]
 * @returns {{ allowed: boolean, violations: string[], totalFiles: number, totalLines: number }}
 */
export function validateDiffBudget(diffSummary, limits = {}) {
  const maxFiles = limits.maxFiles ?? DEFAULT_MAX_FILES_CHANGED;
  const maxLines = limits.maxLines ?? DEFAULT_MAX_LINES_CHANGED;
  const files = Array.isArray(diffSummary?.files) ? diffSummary.files : [];
  const violations = [];

  for (const file of files) {
    if (isBlockedPath(file.path)) {
      violations.push(`Blocked path modified: ${file.path}`);
    }
  }

  const totalFiles = files.length;
  if (totalFiles > maxFiles) {
    violations.push(`File cap exceeded: ${totalFiles} files changed (max ${maxFiles}).`);
  }

  const totalLines = files.reduce(
    (sum, file) => sum + (Number(file.additions) || 0) + (Number(file.deletions) || 0),
    0
  );
  if (totalLines > maxLines) {
    violations.push(`Line cap exceeded: ${totalLines} lines changed (max ${maxLines}).`);
  }

  return {
    allowed: violations.length === 0,
    violations,
    totalFiles,
    totalLines
  };
}

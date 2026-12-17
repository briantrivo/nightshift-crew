/**
 * SonarQube Cloud REST API client for reading open issues and quality gate status.
 */

const DEFAULT_HOST_URL = "https://sonarcloud.io";

/**
 * Parse a SonarQube Cloud quality gate response into a compact normalized structure.
 * @param {Record<string, unknown>} payload
 * @returns {{ status: string, passed: boolean, conditions: Array<Record<string, unknown>> }}
 */
export function parseQualityGatePayload(payload) {
  const projectStatus = /** @type {Record<string, unknown>} */ (payload?.projectStatus ?? {});
  const status = typeof projectStatus.status === "string" ? projectStatus.status : "NONE";
  const rawConditions = Array.isArray(projectStatus.conditions) ? projectStatus.conditions : [];
  const conditions = rawConditions.map((cond) => ({
    metricKey: cond.metricKey ?? "unknown",
    status: cond.status ?? "NONE",
    actualValue: cond.actualValue ?? null,
    errorThreshold: cond.errorThreshold ?? null
  }));
  return {
    status,
    passed: status === "OK",
    conditions
  };
}

/**
 * Parse a SonarQube Cloud `/api/issues/search` payload into normalized issue items.
 * @param {Record<string, unknown>} payload
 * @returns {{ total: number, issues: Array<Record<string, unknown>> }}
 */
export function parseIssuesPayload(payload) {
  const rawIssues = Array.isArray(payload?.issues) ? payload.issues : [];
  const issues = rawIssues.map((issue) => ({
    key: String(issue.key ?? ""),
    rule: String(issue.rule ?? ""),
    severity: String(issue.severity ?? "MAJOR"),
    component: String(issue.component ?? ""),
    line: typeof issue.line === "number" ? issue.line : null,
    message: String(issue.message ?? ""),
    type: String(issue.type ?? "CODE_SMELL"),
    effort: String(issue.effort ?? "")
  }));
  const total = typeof payload?.total === "number" ? payload.total : issues.length;
  return { total, issues };
}

/**
 * Client for SonarQube Cloud API endpoints.
 */
export class SonarQubeClient {
  /**
   * @param {object} [options]
   * @param {string} [options.hostUrl]
   * @param {string} [options.token]
   * @param {string} [options.projectKey]
   * @param {string} [options.organization]
   * @param {typeof fetch} [options.fetchFn]
   */
  constructor(options = {}) {
    const rawHostUrl = String(options.hostUrl ?? process.env.SONAR_HOST_URL ?? DEFAULT_HOST_URL);
    let end = rawHostUrl.length;
    while (end > 0 && rawHostUrl[end - 1] === "/") {
      end -= 1;
    }
    this.hostUrl = rawHostUrl.slice(0, end);
    this.token = options.token ?? process.env.SONAR_TOKEN ?? "";
    this.projectKey = options.projectKey ?? process.env.SONAR_PROJECT_KEY ?? "briantrivo_nightshift-crew";
    this.organization = options.organization ?? process.env.SONAR_ORGANIZATION ?? "briantrivo";
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  /**
   * Return whether a SonarQube token is available for authenticated API calls.
   * @returns {boolean}
   */
  isConfigured() {
    return this.token.trim().length > 0 && this.projectKey.trim().length > 0;
  }

  /**
   * Perform a GET request against SonarQube Cloud with Bearer auth if configured.
   * @param {string} pathname
   * @param {Record<string, string>} params
   * @returns {Promise<{ ok: boolean, status: number, data?: Record<string, unknown>, error?: string }>}
   */
  async getJson(pathname, params) {
    const url = new URL(`${this.hostUrl}${pathname}`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== "") {
        url.searchParams.set(key, value);
      }
    }

    const headers = { Accept: "application/json" };
    if (this.token.trim()) {
      headers.Authorization = `Bearer ${this.token.trim()}`;
    }

    try {
      const response = await this.fetchFn(url.toString(), { method: "GET", headers });
      if (!response.ok) {
        return { ok: false, status: response.status, error: `HTTP ${response.status}` };
      }
      const data = await response.json();
      return { ok: true, status: response.status, data };
    } catch (error) {
      return {
        ok: false,
        status: 0,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }

  /**
   * Fetch open unresolved issues for the configured project.
   * @param {object} [options]
   * @param {string} [options.branch]
   * @param {number} [options.pageSize]
   * @returns {Promise<{ ok: boolean, configured: boolean, total: number, issues: Array<Record<string, unknown>>, error?: string }>}
   */
  async fetchOpenIssues(options = {}) {
    if (!this.isConfigured()) {
      return {
        ok: false,
        configured: false,
        total: 0,
        issues: [],
        error: "SONAR_TOKEN not configured"
      };
    }
    const res = await this.getJson("/api/issues/search", {
      componentKeys: this.projectKey,
      resolved: "false",
      ps: String(options.pageSize ?? 25),
      branch: options.branch ?? ""
    });
    if (!res.ok) {
      return { ok: false, configured: true, total: 0, issues: [], error: res.error };
    }
    const parsed = parseIssuesPayload(res.data ?? {});
    return { ok: true, configured: true, total: parsed.total, issues: parsed.issues };
  }

  /**
   * Fetch the current SonarQube Cloud quality gate status for a branch or project.
   * @param {object} [options]
   * @param {string} [options.branch]
   * @returns {Promise<{ ok: boolean, configured: boolean, status: string, passed: boolean, conditions: Array<Record<string, unknown>>, error?: string }>}
   */
  async fetchQualityGateStatus(options = {}) {
    if (!this.isConfigured()) {
      return {
        ok: false,
        configured: false,
        status: "UNCONFIGURED",
        passed: false,
        conditions: [],
        error: "SONAR_TOKEN not configured"
      };
    }
    const queryParams = {
      projectKey: this.projectKey,
      branch: options.branch ?? ""
    };
    let res = await this.getJson("/api/qualitygates/project_status", queryParams);
    if (!res.ok && res.status === 404 && queryParams.branch) {
      res = await this.getJson("/api/qualitygates/project_status", {
        projectKey: this.projectKey
      });
    }
    if (!res.ok) {
      return {
        ok: false,
        configured: true,
        status: "ERROR",
        passed: false,
        conditions: [],
        error: res.error
      };
    }
    const parsed = parseQualityGatePayload(res.data ?? {});
    return { ok: true, configured: true, ...parsed };
  }
}

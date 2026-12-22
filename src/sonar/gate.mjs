const DEFAULT_TIMEOUT_MS = 30_000;

export function createNoneSonarGate() {
  return {
    mode: "none",
    async check() {
      return {
        mode: "none",
        status: "not_checked",
        checked: false,
        message: "not checked",
        conditions: [],
      };
    },
  };
}

function buildAuthHeaders(token) {
  if (!token) {
    return {};
  }
  return { Authorization: `Bearer ${token}` };
}

function mapGateStatus(rawStatus) {
  if (rawStatus === "OK") {
    return "passed";
  }
  if (rawStatus === "WARN" || rawStatus === "ERROR") {
    return "failed";
  }
  return "error";
}

export function createCloudSonarGate({ baseUrl, token, projectKey, fetchImpl = fetch }) {
  if (!baseUrl || !projectKey) {
    throw new Error("Cloud SonarGate requires baseUrl and projectKey");
  }
  const normalizedBase = baseUrl.replace(/\/+$/, "");

  return {
    mode: "cloud",
    async check({ branch, pullRequest } = {}) {
      const url = new URL(`${normalizedBase}/api/qualitygates/project_status`);
      url.searchParams.set("projectKey", projectKey);
      if (pullRequest) {
        url.searchParams.set("pullRequest", String(pullRequest));
      } else if (branch) {
        url.searchParams.set("branch", branch);
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
      try {
        const res = await fetchImpl(url.toString(), {
          method: "GET",
          headers: {
            Accept: "application/json",
            ...buildAuthHeaders(token),
          },
          signal: controller.signal,
        });
        if (!res.ok) {
          return {
            mode: "cloud",
            status: "error",
            checked: true,
            message: `SonarQube API returned HTTP ${res.status}`,
            conditions: [],
          };
        }
        const body = await res.json();
        const projectStatus = body?.projectStatus ?? {};
        const status = mapGateStatus(projectStatus.status);
        const conditions = Array.isArray(projectStatus.conditions)
          ? projectStatus.conditions
          : [];
        const failedConditions = conditions
          .filter((c) => c.status && c.status !== "OK")
          .map((c) => `${c.metricKey}: ${c.actualValue ?? "?"} (${c.status})`);

        let message = "SonarQube quality gate passed";
        if (status !== "passed") {
          message = failedConditions.length > 0
            ? `SonarQube quality gate failed: ${failedConditions.join("; ")}`
            : `SonarQube quality gate status: ${projectStatus.status ?? "unknown"}`;
        }

        return {
          mode: "cloud",
          status,
          checked: true,
          message,
          conditions,
        };
      } catch (err) {
        return {
          mode: "cloud",
          status: "error",
          checked: true,
          message: `SonarQube quality gate request failed: ${err.message}`,
          conditions: [],
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function createSonarGate(config = {}) {
  if (config.mode === "cloud") {
    return createCloudSonarGate(config);
  }
  return createNoneSonarGate();
}

export async function fetchSonarPullRequests({ baseUrl, token, projectKey, fetchImpl = fetch }) {
  const url = new URL(`${baseUrl.replace(/\/+$/, "")}/api/project_pull_requests/list`);
  url.searchParams.set("project", projectKey);
  const res = await fetchImpl(url.toString(), {
    method: "GET",
    headers: { Accept: "application/json", ...buildAuthHeaders(token) },
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`SonarQube /api/project_pull_requests/list returned HTTP ${res.status}`);
  }
  const body = await res.json();
  return Array.isArray(body?.pullRequests) ? body.pullRequests : [];
}

export async function fetchSonarIssues({
  baseUrl,
  token,
  projectKey,
  statuses = "OPEN,CONFIRMED,REOPENED",
  pageSize = 100,
  fetchImpl = fetch,
}) {
  if (!baseUrl || !projectKey) {
    throw new Error("SonarQube issue search requires baseUrl and projectKey");
  }
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const url = new URL(`${normalizedBase}/api/issues/search`);
  url.searchParams.set("componentKeys", projectKey);
  url.searchParams.set("statuses", statuses);
  url.searchParams.set("ps", String(pageSize));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url.toString(), {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...buildAuthHeaders(token),
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`SonarQube /api/issues/search returned HTTP ${res.status}`);
    }
    const body = await res.json();
    return Array.isArray(body?.issues) ? body.issues : [];
  } finally {
    clearTimeout(timer);
  }
}

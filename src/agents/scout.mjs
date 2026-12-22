import { readFile } from "node:fs/promises";
import { fetchSonarIssues } from "../sonar/gate.mjs";

export const DEFAULT_ALLOWED_SEVERITIES = Object.freeze(["INFO", "MINOR"]);

export const DEFAULT_ALLOWED_RULES = Object.freeze([
  "javascript:S1116", // Empty statement
  "javascript:S1128", // Unused import
  "javascript:S1440", // === instead of ==
  "javascript:S1481", // Unused local variable
  "javascript:S1854", // Useless assignment / dead store
  "javascript:S1871", // Identical branches
  "javascript:S2703", // Undeclared variable
  "javascript:S3504", // var instead of let/const
  "javascript:S3626", // Redundant jump
  "javascript:S3696", // Throw literal instead of Error
  "javascript:S4138", // for-of instead of index loop
  "javascript:S6551", // Object default stringification
  "javascript:S6582", // Optional chaining
  "javascript:S6660", // Unnecessary else after return
  "javascript:S7764", // Prefer globalThis
  "javascript:S7773", // Prefer Number.parseInt, Number.isNaN etc.
  "typescript:S1128",
  "typescript:S1481",
  "typescript:S1854",
  "typescript:S6582",
]);

const OPEN_STATUSES = new Set(["OPEN", "CONFIRMED", "REOPENED"]);
const SEVERITY_ORDER = new Map([
  ["INFO", 0],
  ["MINOR", 1],
  ["MAJOR", 2],
  ["CRITICAL", 3],
  ["BLOCKER", 4],
]);

function parseEffortMinutes(effort) {
  if (typeof effort === "number" && Number.isFinite(effort)) {
    return effort;
  }
  if (typeof effort !== "string") {
    return Number.MAX_SAFE_INTEGER;
  }
  const match = effort.match(/(\d+)\s*min/i);
  if (match) {
    return Number(match[1]);
  }
  return Number.MAX_SAFE_INTEGER;
}

function getEffectiveSeverity(issue) {
  if (typeof issue.severity === "string" && issue.severity.length > 0) {
    return issue.severity.toUpperCase();
  }
  if (Array.isArray(issue.impacts) && issue.impacts.length > 0) {
    const impactSeverity = issue.impacts[0]?.severity;
    if (typeof impactSeverity === "string") {
      const mapped = impactSeverity.toUpperCase();
      if (mapped === "LOW") return "MINOR";
      if (mapped === "MEDIUM") return "MAJOR";
      if (mapped === "HIGH") return "CRITICAL";
      return mapped;
    }
  }
  return "";
}

export function isIssueOpen(issue) {
  if (!issue || typeof issue !== "object") {
    return false;
  }
  if (issue.resolution) {
    return false;
  }
  const status = String(issue.status ?? issue.issueStatus ?? "OPEN").toUpperCase();
  return OPEN_STATUSES.has(status);
}

export function filterAndOrderIssues(issues, options = {}) {
  const allowedRules = new Set(options.allowedRules ?? DEFAULT_ALLOWED_RULES);
  const allowedSeverities = new Set(
    (options.allowedSeverities ?? DEFAULT_ALLOWED_SEVERITIES).map((s) => s.toUpperCase())
  );
  const excludeKeys = new Set(options.excludeKeys ?? []);

  const kept = [];
  for (const issue of issues) {
    if (!issue || !issue.key) {
      continue;
    }
    if (excludeKeys.has(issue.key)) {
      continue;
    }
    if (!isIssueOpen(issue)) {
      continue;
    }
    const severity = getEffectiveSeverity(issue);
    if (!allowedSeverities.has(severity)) {
      continue;
    }
    if (!allowedRules.has(issue.rule)) {
      continue;
    }
    kept.push({
      key: issue.key,
      rule: issue.rule,
      severity,
      component: issue.component ?? "",
      line: issue.line ?? issue.textRange?.startLine ?? null,
      message: issue.message ?? "",
      effort: issue.effort ?? issue.debt ?? null,
    });
  }

  kept.sort((a, b) => {
    const sevDiff = (SEVERITY_ORDER.get(a.severity) ?? 99) - (SEVERITY_ORDER.get(b.severity) ?? 99);
    if (sevDiff !== 0) {
      return sevDiff;
    }
    const effortDiff = parseEffortMinutes(a.effort) - parseEffortMinutes(b.effort);
    if (effortDiff !== 0) {
      return effortDiff;
    }
    return a.key.localeCompare(b.key);
  });

  if (typeof options.maxIssues === "number" && options.maxIssues >= 0) {
    return kept.slice(0, options.maxIssues);
  }
  return kept;
}

async function loadRawIssues({ source, sonar, fetchImpl }) {
  if (source === "sonar") {
    return fetchSonarIssues({
      baseUrl: sonar?.baseUrl,
      token: sonar?.token,
      projectKey: sonar?.projectKey,
      fetchImpl,
    });
  }
  const raw = await readFile(source, "utf8");
  const parsed = JSON.parse(raw);
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (parsed && Array.isArray(parsed.issues)) {
    return parsed.issues;
  }
  throw new Error(`Invalid issues fixture format in ${source}`);
}

export async function runScout({
  source,
  sonar,
  allowedRules,
  allowedSeverities,
  excludeKeys,
  maxIssues,
  fetchImpl,
  logger,
}) {
  const rawIssues = await loadRawIssues({ source, sonar, fetchImpl });
  const queue = filterAndOrderIssues(rawIssues, {
    allowedRules,
    allowedSeverities,
    excludeKeys,
    maxIssues,
  });
  const result = {
    queue,
    totalLoaded: rawIssues.length,
    filteredOut: rawIssues.length - queue.length,
  };

  if (logger) {
    await logger.log("scout", "scout.queued", null, {
      totalLoaded: result.totalLoaded,
      queued: queue.length,
      filteredOut: result.filteredOut,
      issueKeys: queue.map((i) => i.key),
    });
  }
  return result;
}

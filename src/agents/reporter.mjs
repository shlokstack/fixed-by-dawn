import path from "node:path";
import { readRunLog } from "../log.mjs";
import { ensureDir, readJsonIfExists } from "../util/fs.mjs";
import { execGit } from "../util/process.mjs";
import { writeFile } from "node:fs/promises";

const STARTS = new Set(["process.start", "process.resume"]);
const COMMIT_HASH = /^[0-9a-f]{7,64}$/i;
const MAX_REASON_CHARS = 120;
const MAX_REASON_GROUPS = 8;

/** All numbers come from the log entries; no model is involved. */
export function summarizeLog(entries) {
  const finished = new Map();
  for (const entry of entries) {
    if (entry.event === "issue.finished") {
      finished.set(entry.issue, entry);
    }
  }
  const outcomes = [...finished].map(([issueKey, entry]) => ({ issueKey, ...entry.detail }));
  const accepted = outcomes.filter((o) => o.status === "accepted");

  let open = false;
  let crashes = 0;
  for (const entry of entries) {
    if (STARTS.has(entry.event)) {
      crashes += open ? 1 : 0;
      open = true;
    } else if (entry.event === "process.stop") {
      open = false;
    }
  }
  crashes += open && entries.length > 0 ? 1 : 0;

  const events = (name) => entries.filter((e) => e.event === name);
  const queuedKeys = new Set(events("scout.queued").flatMap((e) => e.detail.issueKeys));
  return {
    queued: queuedKeys.size,
    notFinished: [...queuedKeys].filter((key) => !finished.has(key)),
    outcomes,
    accepted,
    passed: accepted.filter((o) => !o.needsHuman),
    unchecked: accepted.filter((o) => o.needsHuman),
    rejected: outcomes.filter((o) => o.status === "rejected"),
    failed: outcomes.filter((o) => o.status === "failed"),
    retried: outcomes.filter((o) => o.attempts > 1).length,
    lastFixAt: [...finished.values()].filter((e) => e.detail.status === "accepted")
      .map((e) => e.timestamp).sort((a, b) => a.localeCompare(b)).at(-1) ?? null,
    uncheckedErrors: new Map(events("publish.unchecked").map((e) => [e.issue, e.detail.error])),
    unverified: new Set(events("fix.unverified").map((e) => e.issue)),
    skipped: new Map(events("issue.skipped").map((e) => [e.issue, e.detail.reason])),
    resumes: events("process.resume").length,
    cooldowns: events("shift.cooldown").length,
    failedPolls: events("poll.failed"),
    unfinishedProcesses: crashes,
    startedAt: entries[0]?.timestamp ?? null,
    endedAt: entries.at(-1)?.timestamp ?? null,
  };
}

/** True for an added diff line whose Number.isNaN/isFinite argument may not be a number. */
function isRiskyLine(line) {
  return line.startsWith("+") && !line.startsWith("+++ ")
    && /Number\.is(?:NaN|Finite)\(/.test(line)
    && !/\bNumber\(/.test(line)
    && !/\btypeof\b/.test(line);
}

/** Returns null when git cannot show the commit. */
async function readCommit(target, commit) {
  if (!target || !COMMIT_HASH.test(commit)) {
    return null;
  }
  try {
    const { stdout } = await execGit(target, [
      "show", "--no-color", "--no-ext-diff", "--no-textconv", "--format=%s", "--unified=0", commit, "--",
    ]);
    const lines = stdout.split(/\r?\n/);
    return { rule: /^fix\(([^)]+)\)/.exec(lines[0])?.[1] ?? "unknown rule", risky: lines.some(isRiskyLine) };
  } catch {
    // The report says that the check could not run.
    return null;
  }
}

async function readCommits(target, outcomes) {
  const commits = new Map();
  for (const o of outcomes) {
    const info = await readCommit(target, o.commit);
    if (info) {
      commits.set(o.issueKey, info);
    }
  }
  return commits;
}

const bullet = (text) => `- ${text}`;
const shortTime = (timestamp) => `${new Date(timestamp).toISOString().slice(0, 16).replace("T", " ")} UTC`;

function shorten(text) {
  // Logged errors can name a commit; the report never shows a full hash.
  const flat = String(text).replace(/\b([0-9a-f]{7})[0-9a-f]{33}\b/g, "$1").replace(/\s+/g, " ").trim();
  return flat.length > MAX_REASON_CHARS ? `${flat.slice(0, MAX_REASON_CHARS)}...` : flat;
}

function link(o) {
  if (!o.pr) {
    return `\`${o.branch}\``;
  }
  const number = /\/pull\/(\d+)/.exec(o.pr)?.[1];
  const label = number ? `#${number}` : "PR";
  return `[${label}](${o.pr})`;
}

const links = (outcomes) => outcomes.map(link).join(", ");

function headline(count) {
  const fixes = count === 1 ? "fix is" : "fixes are";
  return `**${count} ${fixes} ready for review. Nothing was merged.**`;
}

function summaryLine(s) {
  if (!s.startedAt) {
    return "No log entries.";
  }
  const lastFix = s.lastFixAt ? `last fix at ${shortTime(s.lastFixAt)}` : "no fix accepted";
  return `${shortTime(s.startedAt)} to ${shortTime(s.endedAt)}: ${s.queued} queued, ${s.outcomes.length} finished, `
    + `${s.accepted.length} accepted, ${s.passed.length} passed the SonarQube gate, ${s.retried} retried, ${lastFix}.`;
}

function reviewLines(s, commits) {
  if (s.accepted.length === 0) {
    return ["No accepted fixes to check."];
  }
  const risky = s.accepted.filter((o) => commits.get(o.issueKey)?.risky);
  const unread = s.accepted.filter((o) => !commits.has(o.issueKey));
  const lines = [];
  if (risky.length > 0) {
    lines.push(
      "These add Number.isNaN( or Number.isFinite( with no Number( or typeof on the line, so behaviour can differ from the global functions.",
      bullet(links(risky)),
    );
  }
  if (unread.length > 0) {
    lines.push(`The check could not run for ${unread.length} of ${s.accepted.length} accepted fix(es): git could not be read.`);
  }
  return lines.length > 0 ? lines : ["None found in the added lines."];
}

/** One line per distinct reason, so that the report stays short on a bad night. */
function groupedByReason(label, outcomes, reasonOf) {
  const groups = new Map();
  for (const o of outcomes) {
    const reason = shorten(reasonOf(o) || "no reason logged");
    groups.set(reason, [...(groups.get(reason) ?? []), o]);
  }
  const all = [...groups];
  const lines = all.slice(0, MAX_REASON_GROUPS)
    .map(([reason, group]) => bullet(`${label} (${reason}): ${links(group)}`));
  const rest = all.slice(MAX_REASON_GROUPS).flatMap(([, group]) => group);
  if (rest.length > 0) {
    lines.push(bullet(`${label} (other reasons, see the log): ${links(rest)}`));
  }
  return lines;
}

function problemLines(s) {
  const reasons = (o) => (o.reasons ?? []).join(" | ");
  const lines = [
    ...groupedByReason("Failed", s.failed, reasons),
    ...groupedByReason("Rejected", s.rejected, reasons),
    ...groupedByReason("SonarQube not checked", s.unchecked, (o) => s.uncheckedErrors.get(o.issueKey) ?? o.sonar),
  ];
  if (s.unverified.size > 0) {
    const affected = s.outcomes.filter((o) => s.unverified.has(o.issueKey));
    lines.push(bullet(`Tirion could not verify its own edit (fix.unverified): ${s.unverified.size}. ${links(affected)}`));
  }
  if (s.skipped.size > 0) {
    const why = [...new Set(s.skipped.values())].join(", ");
    lines.push(bullet(`Skipped issues: ${s.skipped.size} (${shorten(why)})`));
  }
  if (s.notFinished.length > 0) {
    lines.push(bullet(`Queued but not finished: ${s.notFinished.join(", ")}`));
  }
  if (s.resumes > 0) {
    lines.push(bullet(`Resumes: ${s.resumes}`));
  }
  if (s.unfinishedProcesses > 0) {
    lines.push(bullet(`${s.unfinishedProcesses} process(es) ended without a clean stop; check the log`));
  }
  if (s.cooldowns > 0) {
    lines.push(bullet(`Cooldowns after repeated failures: ${s.cooldowns}`));
  }
  const poll = s.failedPolls.at(-1);
  if (poll) {
    lines.push(bullet(`Poll at ${poll.timestamp} failed: ${shorten(poll.detail.error)} (${s.failedPolls.length} failed in all)`));
  }
  return lines.length > 0 ? lines : ["Nothing in this run's log."];
}

function otherLines(s, commits) {
  const others = s.accepted.filter((o) => !commits.get(o.issueKey)?.risky);
  if (others.length === 0) {
    return ["No other accepted fixes."];
  }
  const counts = new Map();
  for (const o of others) {
    const rule = commits.get(o.issueKey)?.rule ?? "rule not readable from git";
    counts.set(rule, (counts.get(rule) ?? 0) + 1);
  }
  const byRule = [...counts].sort((a, b) => b[1] - a[1]).map(([rule, count]) => `${rule}: ${count}`);
  return [bullet(`By rule: ${byRule.join(", ")}`), bullet(links(others))];
}

/** `commits` maps an issue key to what git says about its fix; a missing key means git could not be read. */
export function renderReport(runId, entries, commits = new Map()) {
  const s = summarizeLog(entries);
  return [
    `# Morning report: ${runId}`,
    "",
    headline(s.accepted.length),
    "",
    summaryLine(s),
    "",
    "## Review these first",
    ...reviewLines(s, commits),
    "",
    "## What went wrong",
    ...problemLines(s),
    "",
    "## Everything else",
    ...otherLines(s, commits),
    "",
  ].join("\n");
}

export async function writeReport({ runDir: givenRunDir, runId }) {
  const runDir = path.resolve(givenRunDir);
  const reportPath = path.resolve(runDir, "morning-report.md");
  if (!reportPath.startsWith(runDir + path.sep)) {
    throw new Error(`Report path is outside the run directory: ${reportPath}`);
  }
  const entries = await readRunLog(path.join(runDir, "night-shift.log.jsonl"));
  const run = await readJsonIfExists(path.join(runDir, "run.json"));
  const commits = await readCommits(run?.target, summarizeLog(entries).accepted);
  await ensureDir(runDir);
  await writeFile(reportPath, renderReport(runId, entries, commits), "utf8");
  return reportPath;
}

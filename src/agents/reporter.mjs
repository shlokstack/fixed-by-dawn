import path from "node:path";
import { readRunLog } from "../log.mjs";
import { ensureDir } from "../util/fs.mjs";
import { writeFile } from "node:fs/promises";

const STARTS = new Set(["process.start", "process.resume"]);

/** All numbers come from the log entries; no model is involved. */
export function summarizeLog(entries) {
  const finished = new Map();
  for (const entry of entries) {
    if (entry.event === "issue.finished") {
      finished.set(entry.issue, entry.detail);
    }
  }
  const outcomes = [...finished].map(([issueKey, detail]) => ({ issueKey, ...detail }));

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

  const queuedKeys = new Set(
    entries.filter((e) => e.event === "scout.queued").flatMap((e) => e.detail.issueKeys),
  );
  return {
    queued: queuedKeys.size,
    notFinished: [...queuedKeys].filter((key) => !finished.has(key)),
    failedPolls: entries.filter((e) => e.event === "poll.failed"),
    outcomes,
    accepted: outcomes.filter((o) => o.status === "accepted"),
    rejected: outcomes.filter((o) => o.status === "rejected"),
    failed: outcomes.filter((o) => o.status === "failed"),
    restarts: entries.filter((e) => e.event === "process.resume").length,
    unfinishedProcesses: crashes,
    stopped: entries.filter((e) => e.event === "process.stop").at(-1)?.detail.reason ?? null,
    idlePolls: entries.filter((e) => e.event === "poll.idle").length,
    startedAt: entries[0]?.timestamp ?? null,
    endedAt: entries.at(-1)?.timestamp ?? null,
  };
}

const bullet = (text) => `- ${text}`;
const prNote = (o) => (o.pr ? `; PR ${o.pr}` : "");

function needsHumanLines(s) {
  const lines = [];
  for (const o of s.accepted.filter((x) => x.needsHuman)) {
    lines.push(bullet(`${o.issueKey}: ${o.sonar || "SonarQube not checked"}; review branch ${o.branch} (${o.commit})${prNote(o)}`));
  }
  for (const o of s.accepted.filter((x) => !x.needsHuman)) {
    lines.push(bullet(`${o.issueKey}: accepted, review and merge branch ${o.branch} (${o.commit})${prNote(o)}`));
  }
  for (const o of [...s.rejected, ...s.failed]) {
    lines.push(bullet(`${o.issueKey}: ${o.status} after ${o.attempts ?? "?"} attempt(s), no fix to merge${prNote(o)}`));
  }
  if (s.notFinished.length > 0) {
    lines.push(bullet(`Queued but not finished: ${s.notFinished.join(", ")}`));
  }
  if (s.unfinishedProcesses > 0) {
    lines.push(bullet(`${s.unfinishedProcesses} process(es) ended without a clean stop; check the log`));
  }
  return lines;
}

function failureLines(s) {
  const lines = [];
  for (const o of [...s.rejected, ...s.failed]) {
    lines.push(bullet(`${o.issueKey} (${o.status}): ${(o.reasons ?? []).join(" | ") || "no reason logged"}`));
  }
  for (const o of s.accepted.filter((x) => x.firstRejection?.length > 0)) {
    lines.push(bullet(`${o.issueKey}: first attempt rejected (${o.firstRejection.join(" | ")}), accepted on retry`));
  }
  for (const poll of s.failedPolls) {
    lines.push(bullet(`Poll at ${poll.timestamp} failed: ${poll.detail.error}`));
  }
  return lines;
}

export function renderReport(runId, entries) {
  const s = summarizeLog(entries);
  const none = (lines) => (lines.length > 0 ? lines : ["- none"]);
  return [
    `# Morning report: ${runId}`,
    "",
    `Log window: ${s.startedAt ?? "no log entries"} to ${s.endedAt ?? "no log entries"}`,
    `Last stop reason: ${s.stopped ?? "none logged (the run may still be going or was killed)"}`,
    "",
    "## Numbers",
    bullet(`Queued: ${s.queued}`),
    bullet(`Finished: ${s.outcomes.length}`),
    bullet(`Accepted: ${s.accepted.length}`),
    bullet(`Rejected: ${s.rejected.length}`),
    bullet(`Failed (error): ${s.failed.length}`),
    bullet(`Restarts (resumes): ${s.restarts}`),
    bullet(`Idle polls: ${s.idlePolls}`),
    "",
    "## Failures",
    ...none(failureLines(s)),
    "",
    "## Needs a human",
    ...none(needsHumanLines(s)),
    "",
  ].join("\n");
}

export async function writeReport({ runDir, runId }) {
  const entries = await readRunLog(path.join(runDir, "night-shift.log.jsonl"));
  const reportPath = path.join(runDir, "morning-report.md");
  await ensureDir(runDir);
  await writeFile(reportPath, renderReport(runId, entries), "utf8");
  return reportPath;
}

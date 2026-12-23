import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { renderReport, writeReport } from "../src/agents/reporter.mjs";
import { createRunLogger } from "../src/log.mjs";
import { execGit } from "../src/util/process.mjs";
import { makeWorkspace } from "./helpers/fixture.mjs";

const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@localhost"];

const finished = (key, detail = {}) => ({
  timestamp: "2026-01-01T01:00:00.000Z", event: "issue.finished", issue: key,
  detail: {
    status: "accepted", attempts: 1, commit: "", branch: `dawn/${key}`, needsHuman: false,
    pr: `https://github.com/me/fork/pull/${key.slice(1)}`, ...detail,
  },
});

/** Commits one new line on top of the current head and returns the commit hash. */
async function commitLine(ws, key, line) {
  await writeFile(path.join(ws.target, "src", `${key}.js`), `${line}\n`);
  await execGit(ws.target, [...IDENTITY, "commit", "-q", "-a", "-m", `fix(javascript:S7773): message [${key}]`]);
  return (await execGit(ws.target, ["rev-parse", "HEAD"])).stdout.trim();
}

test("the report lists risky Number.is* fixes first and the rest by rule", async () => {
  const lines = {
    K1: "Number.isNaN(x);",
    K2: "Number.isFinite(Number(x));",
    K3: "typeof x === 'number' && Number.isNaN(x);",
    K4: "Number.isFinite(x);",
  };
  const ws = await makeWorkspace(Object.keys(lines));
  const logger = createRunLogger(path.join(ws.root, "night-shift.log.jsonl"));
  for (const [key, line] of Object.entries(lines)) {
    const { detail } = finished(key, { commit: await commitLine(ws, key, line) });
    await logger.log("workflow", "issue.finished", key, detail);
  }
  await writeFile(path.join(ws.root, "run.json"), JSON.stringify({ target: ws.target }));

  const report = await readFile(await writeReport({ runDir: ws.root, runId: "r1" }), "utf8");
  const [, review, problems, others] = report.split("\n## ");
  assert.match(report, /\*\*4 fixes are ready for review\. Nothing was merged\.\*\*/);
  assert.match(review, /\[#1\]\(\S+\/pull\/1\), \[#4\]\(\S+\/pull\/4\)/);
  assert.doesNotMatch(review, /#[23]/);
  assert.match(problems, /Nothing in this run's log/);
  assert.match(others, /javascript:S7773: 2\n/);
  assert.match(others, /\[#2\].*\[#3\]/);
  assert.doesNotMatch(report, /[0-9a-f]{40}/);
});

test("the report says when the check could not run", () => {
  const report = renderReport("r1", [finished("K1", { pr: "", commit: "abcdef1" })]);
  assert.match(report, /check could not run for 1 of 1/);
  assert.match(report, /`dawn\/K1`/);
});

test("a report for 75 issues stays short and states what went wrong", () => {
  const entries = Array.from({ length: 75 }, (_, i) => finished(`K${i}`, { needsHuman: true, attempts: 2 }));
  entries.push(
    ...entries.map((e) => ({ event: "publish.unchecked", issue: e.issue, detail: { error: `no analysis of ${e.issue} at ${"a".repeat(40)}` } })),
    { event: "fix.unverified", issue: "K1", detail: {} },
    { event: "issue.skipped", issue: "K2", detail: { reason: "already finished" } },
    { event: "process.resume", detail: {} },
    { event: "shift.cooldown", detail: {} },
    finished("K75", { status: "failed", reasons: [`broken\n${"x".repeat(500)}`] }),
  );
  const report = renderReport("r1", entries);
  assert.ok(report.split("\n").length <= 60);
  assert.match(report, /, 75 retried,/);
  assert.doesNotMatch(report, /[0-9a-f]{40}/);
  assert.match(report, /Failed \(broken x+\.\.\.\)/);
  assert.match(report, /other reasons, see the log/);
  assert.match(report, /fix\.unverified\): 1\./);
  assert.match(report, /Skipped issues: 1 \(already finished\)/);
  assert.match(report, /Resumes: 1/);
  assert.match(report, /Cooldowns after repeated failures: 1/);
});

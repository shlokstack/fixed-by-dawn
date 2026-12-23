import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import path from "node:path";
import { test } from "node:test";
import { branchName, safeName } from "../src/agents/fixer.mjs";
import { filterAndOrderIssues } from "../src/agents/scout.mjs";
import { reportRun, startRun } from "../src/run.mjs";
import { execCommand, execGit } from "../src/util/process.mjs";
import { issuePaths } from "../src/workflow.mjs";
import {
  CLI, NO_ERROR_TESTS, commitsAhead, makeIssue, makeWorkspace, readLog, readResult, setMode, tirionCalls,
} from "./helpers/fixture.mjs";

const runOptions = (ws) => ({
  runsDir: ws.runsDir, target: ws.target, issues: ws.issuesFile,
  testCommand: NO_ERROR_TESTS, tirionCommand: ws.tirionCommand, env: {},
});

const cliArgs = (ws) => [
  CLI, "run", "--runs-dir", ws.runsDir, "--target", ws.target, "--issues", ws.issuesFile,
  "--test-command", JSON.stringify(NO_ERROR_TESTS), "--tirion-command", JSON.stringify(ws.tirionCommand),
];

async function waitFor(condition, what, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test("a run id that is not a single safe path segment is rejected", async () => {
  const ws = await makeWorkspace(["AAA"]);
  for (const runId of ["../x", "..", ".", "a/b", "a\\b", ""]) {
    await assert.rejects(reportRun({ runsDir: ws.runsDir, runId }), /Invalid run id/);
  }
});

test("scout keeps only open, low-severity, allowlisted issues, in order", () => {
  const issues = [
    makeIssue("B", "MINOR"),
    makeIssue("A", "MINOR"),
    makeIssue("C", "INFO"),
    makeIssue("MAJORONE", "MAJOR"),
    { ...makeIssue("OTHERRULE"), rule: "javascript:S9999" },
    { ...makeIssue("CLOSED"), status: "CLOSED", resolution: "FIXED" },
  ];
  const keys = filterAndOrderIssues(issues).map((i) => i.key);
  assert.deepEqual(keys, ["C", "A", "B"]);
  assert.deepEqual(filterAndOrderIssues(issues, { maxIssues: 1 }).map((i) => i.key), ["C"]);
});

test("a good fix is accepted with one commit; gate none is never reported as passed", async () => {
  const ws = await makeWorkspace(["AAA"]);
  const { runId, reason } = await startRun(runOptions(ws));
  const runDir = path.join(ws.runsDir, runId);
  assert.equal(reason, "queue_done");

  const result = await readResult(runDir, "AAA");
  assert.equal(result.status, "accepted");
  assert.equal(result.needsHuman, true);
  assert.equal(result.sonar, "tests passed, SonarQube not checked");
  assert.equal(await commitsAhead(ws, "AAA"), 1);

  const report = await readFile(await reportRun({ runsDir: ws.runsDir, runId }), "utf8");
  assert.match(report, /SonarQube not checked/);
  assert.match(report, /1 accepted, 0 passed the SonarQube gate/);
  assert.doesNotMatch(report, /SonarQube (quality gate )?passed/);
});

test("keys that differ only in case never share a file, folder or branch name", async () => {
  const keys = ["KEY-LrA", "KEY-Lra"];
  const ws = await makeWorkspace(["AAA", "BBB"]);
  // The two source files must not differ only in case themselves.
  const issues = keys.map((key, i) => ({ ...makeIssue(key), component: `src/${["AAA", "BBB"][i]}.js` }));
  await writeFile(ws.issuesFile, JSON.stringify(issues));
  const names = new Set(keys.map((key) => safeName(key).toLowerCase()));
  assert.equal(names.size, 2);

  const { runId } = await startRun(runOptions(ws));
  const runDir = path.join(ws.runsDir, runId);

  assert.deepEqual((await tirionCalls(ws)).sort(), [...keys].sort());
  for (const key of keys) {
    const result = await readResult(runDir, key);
    assert.equal(result.issueKey, key);
    assert.equal(result.status, "accepted");
    assert.equal(result.branch, branchName(key));
    assert.equal(await commitsAhead(ws, key), 1);
  }
});

test("a rejection returns to the fixer once, then the issue is accepted", async () => {
  const ws = await makeWorkspace(["RRR"]);
  await setMode(ws, "RRR", "bad-then-good");
  const { runId } = await startRun(runOptions(ws));

  const result = await readResult(path.join(ws.runsDir, runId), "RRR");
  assert.equal(result.status, "accepted");
  assert.equal(result.attempts, 2);
  assert.match(result.firstRejection.join(" "), /test files changed/);
  assert.deepEqual(await tirionCalls(ws), ["RRR", "RRR"]);
  assert.equal(await commitsAhead(ws, "RRR"), 1);
});

test("an issue that is rejected twice is given up after exactly two attempts", async () => {
  const ws = await makeWorkspace(["BAD"]);
  await setMode(ws, "BAD", "always-bad");
  const { runId, reportPath } = await startRun(runOptions(ws));

  const result = await readResult(path.join(ws.runsDir, runId), "BAD");
  assert.equal(result.status, "rejected");
  assert.equal(result.attempts, 2);
  assert.equal((await tirionCalls(ws)).length, 2);
  assert.match(await readFile(reportPath, "utf8"), /Rejected \(.*test files changed.*\): `dawn\/BAD-/);
});

test("kill while Fixer is in flight, then resume: finished work is not redone", async () => {
  const ws = await makeWorkspace(["AAA", "BBB"]);
  await setMode(ws, "BBB", "hang");

  const child = spawn(process.execPath, cliArgs(ws), { stdio: "ignore" });
  await waitFor(() => existsSync(path.join(ws.control, "started-BBB")), "Fixer to start on BBB");
  child.kill();
  await once(child, "exit");
  await rm(path.join(ws.control, "mode-BBB"));

  const [runId] = await readdir(ws.runsDir);
  const runDir = path.join(ws.runsDir, runId);
  assert.equal(existsSync(issuePaths(runDir, "AAA").result), true);
  assert.equal(existsSync(issuePaths(runDir, "BBB").result), false);
  const firstCommit = (await execGit(ws.target, ["rev-parse", branchName("AAA")])).stdout.trim();

  const resumed = await execCommand(
    process.execPath, [CLI, "resume", "--runs-dir", ws.runsDir, "--run", runId], { timeoutMs: 120_000 },
  );
  assert.equal(resumed.exitCode, 0, resumed.stderr);

  assert.equal((await readResult(runDir, "AAA")).status, "accepted");
  assert.equal((await readResult(runDir, "BBB")).status, "accepted");
  assert.equal((await execGit(ws.target, ["rev-parse", branchName("AAA")])).stdout.trim(), firstCommit);
  assert.equal(await commitsAhead(ws, "AAA"), 1);
  assert.equal(await commitsAhead(ws, "BBB"), 1);
  assert.deepEqual((await tirionCalls(ws)).sort(), ["AAA", "BBB", "BBB"]);

  const log = await readLog(runDir);
  const resume = log.find((e) => e.agent === "workflow" && e.event === "resume");
  assert.equal(resume.issue, "BBB");
  assert.equal(resume.detail.resumedFromStep, "fix1");
  assert.equal(log.filter((e) => e.event === "process.resume").length, 1);
  assert.equal(log.some((e) => e.event === "issue.skipped" && e.issue === "AAA"), true);

  const report = await readFile(path.join(runDir, "morning-report.md"), "utf8");
  assert.match(report, /Resumes: 1/);
  assert.match(report, /ended without a clean stop/);
});

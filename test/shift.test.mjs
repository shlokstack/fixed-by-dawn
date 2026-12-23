import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { main } from "../src/cli.mjs";
import { startRun } from "../src/run.mjs";
import { execCommand } from "../src/util/process.mjs";
import {
  CLI, NO_ERROR_TESTS, makeIssue, makeWorkspace, readLog, readResult, setMode, tirionCalls,
} from "./helpers/fixture.mjs";

const seconds = (n) => ({ hours: n / 3600, minutes: n / 60 });

const runOptions = (ws, extra) => ({
  runsDir: ws.runsDir, target: ws.target, issues: ws.issuesFile,
  testCommand: NO_ERROR_TESTS, tirionCommand: ws.tirionCommand, env: {}, ...extra,
});

const writeIssues = (ws, keys) => writeFile(ws.issuesFile, JSON.stringify(keys.map((key) => makeIssue(key))));

async function waitFor(condition, what, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await sleep(100);
  }
}

async function logHas(ws, event) {
  const [runId] = await readdir(ws.runsDir).catch(() => []);
  if (!runId) {
    return false;
  }
  const log = await readLog(path.join(ws.runsDir, runId)).catch(() => []);
  return log.some((entry) => entry.event === event);
}

test("shift options are validated", async () => {
  const base = ["run", "--target", ".", "--issues", "x.json", "--test-command", '["node"]'];
  await assert.rejects(main([...base, "--poll-minutes", "5"]), /needs --hours/);
  for (const bad of ["0", "abc", "", "1000"]) {
    await assert.rejects(main([...base, `--hours=${bad}`]), /--hours must be/);
  }
  await assert.rejects(main([...base, "--hours", "1", "--poll-minutes", "0"]), /--poll-minutes must be/);
});

test("--max-issues defaults to 200 in a shift, 10 otherwise, and an explicit value wins", async () => {
  const ws = await makeWorkspace(["AAA"]);
  await writeIssues(ws, []);
  const maxIssuesFor = async (name, extra) => {
    const runsDir = path.join(ws.root, name);
    await main([
      "run", "--runs-dir", runsDir, "--target", ws.target, "--issues", ws.issuesFile,
      "--test-command", JSON.stringify(NO_ERROR_TESTS), ...extra,
    ], () => {});
    const [runId] = await readdir(runsDir);
    return JSON.parse(await readFile(path.join(runsDir, runId, "run.json"), "utf8")).maxIssues;
  };
  const shift = ["--hours", String(seconds(0.1).hours)];

  assert.equal(await maxIssuesFor("plain", []), 10);
  assert.equal(await maxIssuesFor("shift", shift), 200);
  assert.equal(await maxIssuesFor("explicit", [...shift, "--max-issues", "7"]), 7);
});

test("without --hours the consecutive-failure limit still ends the run", async () => {
  const ws = await makeWorkspace(["AAA", "BBB"]);
  await setMode(ws, "AAA", "always-bad");
  const { reason } = await startRun(runOptions(ws, { maxConsecutiveFailures: 1 }));

  assert.equal(reason, "consecutive_failure_limit");
  assert.deepEqual(await tirionCalls(ws), ["AAA", "AAA"]);
});

test("a shift cools down after repeated failures and carries on", async () => {
  const ws = await makeWorkspace(["AAA", "BBB"]);
  await setMode(ws, "AAA", "always-bad");
  const { runId, reason } = await startRun(runOptions(ws, {
    hours: seconds(20).hours, pollMinutes: seconds(0.5).minutes, maxConsecutiveFailures: 1,
  }));

  assert.equal(reason, "time_up");
  const runDir = path.join(ws.runsDir, runId);
  assert.equal((await readResult(runDir, "BBB")).status, "accepted");
  const events = (await readLog(runDir)).map((entry) => entry.event);
  assert.equal(events.filter((event) => event === "shift.cooldown").length, 1);
});

test("a cooldown never waits past the end time", async () => {
  const ws = await makeWorkspace(["AAA"]);
  await setMode(ws, "AAA", "always-bad");
  const started = Date.now();
  const { runId, reason } = await startRun(runOptions(ws, {
    hours: seconds(10).hours, pollMinutes: 60, maxConsecutiveFailures: 1,
  }));

  assert.equal(reason, "time_up");
  assert.ok(Date.now() - started < 60_000, "waited for the whole poll interval");
  assert.ok((await readLog(path.join(ws.runsDir, runId))).some((entry) => entry.event === "shift.cooldown"));
});

test("a shift picks up new issues when it polls and stays open at the issue limit", async () => {
  const ws = await makeWorkspace(["AAA", "BBB", "CCC"]);
  await writeIssues(ws, ["AAA"]);
  const running = startRun(runOptions(ws, { hours: seconds(20).hours, pollMinutes: seconds(0.2).minutes, maxIssues: 2 }));
  await waitFor(() => logHas(ws, "poll.idle"), "an idle poll");
  await writeIssues(ws, ["AAA", "BBB", "CCC"]);
  const { runId, reason, reportPath } = await running;

  assert.equal(reason, "time_up");
  const log = await readLog(path.join(ws.runsDir, runId));
  assert.ok(log.some((entry) => entry.event === "poll.idle" && entry.detail.reason === "issue limit reached"));
  assert.ok(log.at(-1).timestamp >= log[0].detail.endsAt, "stopped before the end time");
  assert.equal((await readResult(path.join(ws.runsDir, runId), "BBB")).status, "accepted");
  assert.deepEqual(await tirionCalls(ws), ["AAA", "BBB"]);
  assert.match(await readFile(reportPath, "utf8"), /Queued: 2/);
});

test("a shift logs idle and failed polls and stops when the time is up", async () => {
  const ws = await makeWorkspace(["AAA"]);
  const running = startRun(runOptions(ws, { hours: seconds(8).hours, pollMinutes: seconds(0.5).minutes }));
  await waitFor(() => logHas(ws, "poll.idle"), "an idle poll");
  await writeFile(ws.issuesFile, "not json");
  const { runId, reason, reportPath } = await running;

  assert.equal(reason, "time_up");
  assert.deepEqual(await tirionCalls(ws), ["AAA"]);
  const log = await readLog(path.join(ws.runsDir, runId));
  const { endsAt } = log[0].detail;
  assert.ok(log.at(-1).timestamp >= endsAt, "stopped before the end time");
  const report = await readFile(reportPath, "utf8");
  assert.match(report, /Idle polls: [1-9]/);
  assert.match(report, /Poll at .* failed/);
});

test("a resumed shift keeps its original end time", async () => {
  const ws = await makeWorkspace(["AAA", "BBB"]);
  await setMode(ws, "BBB", "hang");
  const child = spawn(process.execPath, [
    CLI, "run", "--runs-dir", ws.runsDir, "--target", ws.target, "--issues", ws.issuesFile,
    "--test-command", JSON.stringify(NO_ERROR_TESTS), "--tirion-command", JSON.stringify(ws.tirionCommand),
    "--hours", String(seconds(20).hours),
  ], { stdio: "ignore" });
  await waitFor(() => existsSync(path.join(ws.control, "started-BBB")), "Fixer to start on BBB");
  child.kill();
  await once(child, "exit");
  await rm(path.join(ws.control, "mode-BBB"));

  const [runId] = await readdir(ws.runsDir);
  const runDir = path.join(ws.runsDir, runId);
  const readRun = async () => JSON.parse(await readFile(path.join(runDir, "run.json"), "utf8"));
  const { endsAt } = await readRun();
  await sleep(Math.max(Date.parse(endsAt) - Date.now(), 0) + 100);

  const resumed = await execCommand(
    process.execPath, [CLI, "resume", "--runs-dir", ws.runsDir, "--run", runId], { timeoutMs: 60_000 },
  );
  assert.equal(resumed.exitCode, 0, resumed.stderr);
  assert.match(resumed.stdout, /stopped \(time_up\)/);
  assert.equal((await readRun()).endsAt, endsAt);
  assert.deepEqual(await tirionCalls(ws), ["AAA", "BBB"]);
  assert.match(await readFile(path.join(runDir, "morning-report.md"), "utf8"), /not finished: BBB/);
});

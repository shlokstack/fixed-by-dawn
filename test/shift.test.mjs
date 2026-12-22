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

test("a shift picks up new issues when it polls, up to the issue limit", async () => {
  const ws = await makeWorkspace(["AAA", "BBB", "CCC"]);
  await writeIssues(ws, ["AAA"]);
  const running = startRun(runOptions(ws, { hours: 1, pollMinutes: seconds(0.2).minutes, maxIssues: 2 }));
  await waitFor(() => logHas(ws, "poll.idle"), "an idle poll");
  await writeIssues(ws, ["AAA", "BBB", "CCC"]);
  const { runId, reason, reportPath } = await running;

  assert.equal(reason, "max_issues_reached");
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

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { buildTask } from "../src/agents/fixer.mjs";
import { filterAndOrderIssues } from "../src/agents/scout.mjs";
import { main } from "../src/cli.mjs";
import { startRun } from "../src/run.mjs";
import { execCommand } from "../src/util/process.mjs";
import { CLI, NO_ERROR_TESTS, makeIssue, makeWorkspace, readLog, tirionCalls } from "./helpers/fixture.mjs";

const PACE_MS = 6000;
const PACE_MINUTES = PACE_MS / 60_000;

const runOptions = (ws, extra) => ({
  runsDir: ws.runsDir, target: ws.target, issues: ws.issuesFile,
  testCommand: NO_ERROR_TESTS, tirionCommand: ws.tirionCommand, env: {}, ...extra,
});

const readRunJson = async (runDir) => JSON.parse(await readFile(path.join(runDir, "run.json"), "utf8"));
const waitsIn = (log) => log.filter((entry) => entry.event === "pace.wait").map((entry) => entry.issue);

test("S7773 is allowed and the Fixer is told to keep behaviour identical", () => {
  const issue = { ...makeIssue("AAA"), rule: "javascript:S7773" };
  assert.equal(filterAndOrderIssues([issue]).length, 1);
  assert.match(buildTask(issue), /Keep runtime behaviour identical.*Number\(x\)/);
});

test("--pace-minutes is validated", async () => {
  const base = ["run", "--target", ".", "--issues", "x.json", "--test-command", '["node"]'];
  for (const bad of ["-1", "abc", "", "2000"]) {
    await assert.rejects(main([...base, `--pace-minutes=${bad}`]), /--pace-minutes must be/);
  }
});

test("issue starts are spaced by the pace, with no wait after the last one", async () => {
  const ws = await makeWorkspace(["AAA", "BBB"]);
  const { runId, reason } = await startRun(runOptions(ws, { paceMinutes: PACE_MINUTES }));

  assert.equal(reason, "queue_done");
  const runDir = path.join(ws.runsDir, runId);
  assert.equal((await readRunJson(runDir)).paceMinutes, PACE_MINUTES);
  const log = await readLog(runDir);
  assert.deepEqual(waitsIn(log), ["BBB"]);
  const [first, second] = log.filter((entry) => entry.event === "fix.started").map((e) => Date.parse(e.timestamp));
  assert.ok(second - first >= PACE_MS - 500, `started only ${second - first} ms apart`);
});

test("a pace wait never goes past the end time", async () => {
  const ws = await makeWorkspace(["AAA", "BBB"]);
  const started = Date.now();
  const { reason } = await startRun(runOptions(ws, { hours: 10 / 3600, paceMinutes: 60 }));

  assert.equal(reason, "time_up");
  assert.ok(Date.now() - started < 60_000, "waited for the whole pace");
  assert.deepEqual(await tirionCalls(ws), ["AAA"]);
});

test("resume keeps the pace and does not wait for issues already finished", async () => {
  const ws = await makeWorkspace(["AAA", "BBB", "CCC"]);
  const child = spawn(process.execPath, [
    CLI, "run", "--runs-dir", ws.runsDir, "--target", ws.target, "--issues", ws.issuesFile,
    "--test-command", JSON.stringify(NO_ERROR_TESTS), "--tirion-command", JSON.stringify(ws.tirionCommand),
    "--pace-minutes", String(PACE_MINUTES),
  ], { stdio: "ignore" });
  const runDirNow = async () => path.join(ws.runsDir, (await readdir(ws.runsDir))[0]);
  const deadline = Date.now() + 60_000;
  while (!(await runDirNow().then(readLog).then(waitsIn).catch(() => [])).includes("BBB")) {
    assert.ok(Date.now() < deadline, "timed out waiting for the first pace wait");
    await sleep(100);
  }
  child.kill();
  await once(child, "exit");

  const runDir = await runDirNow();
  const resumed = await execCommand(
    process.execPath, [CLI, "resume", "--runs-dir", ws.runsDir, "--run", path.basename(runDir)], { timeoutMs: 60_000 },
  );
  assert.equal(resumed.exitCode, 0, resumed.stderr);
  const log = await readLog(runDir);
  const afterResume = log.slice(log.findIndex((entry) => entry.event === "process.resume"));
  assert.deepEqual(waitsIn(afterResume), ["CCC"]);
  assert.deepEqual(await tirionCalls(ws), ["AAA", "BBB", "CCC"]);
});

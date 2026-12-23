import assert from "node:assert/strict";
import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { branchName, safeName } from "../src/agents/fixer.mjs";
import { main } from "../src/cli.mjs";
import { resumeRun, startRun } from "../src/run.mjs";
import { execCommand, execGit } from "../src/util/process.mjs";
import {
  CLI, NO_ERROR_TESTS, makeWorkspace, readLog, readResult, setMode, tirionCalls,
} from "./helpers/fixture.mjs";

const FAKE_GH = path.join(path.dirname(fileURLToPath(import.meta.url)), "helpers", "fake-gh.mjs");
const FAKE_SCANNER = path.join(path.dirname(FAKE_GH), "fake-scanner.mjs");
const REPO = "me/fork";
const TOKEN = "secret-sonar-token";

async function makePublishWorkspace(keys) {
  const ws = await makeWorkspace(keys);
  const origin = path.join(ws.root, "origin.git");
  await execGit(ws.root, ["init", "-q", "--bare", origin]);
  await execGit(ws.target, ["remote", "add", "origin", origin]);
  return { ...ws, origin };
}

const remoteSha = async (ws, key) =>
  (await execGit(ws.origin, ["rev-parse", `refs/heads/${branchName(key)}`])).stdout.trim();

/** Fake SonarQube: every known PR is analysed at the sha now on the origin; `gates` are served in order. */
function fakeSonar(ws, key, gates) {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    const body = url.includes("/project_pull_requests/list")
      ? { pullRequests: [{ key: "1", commit: { sha: await remoteSha(ws, key) } }] }
      : { projectStatus: gates.shift() };
    return { ok: true, json: async () => body };
  };
  return { urls, fetchImpl };
}

const options = (ws, fetchImpl, extra = {}) => ({
  runsDir: ws.runsDir, target: ws.target, issues: ws.issuesFile,
  testCommand: NO_ERROR_TESTS, tirionCommand: ws.tirionCommand, env: {},
  publish: {
    repo: REPO, sonarProject: "proj", ghCommand: [process.execPath, FAKE_GH, ws.control],
    baseBranch: "master", sonarWaitMinutes: 0.001, ...extra,
  },
  publishDeps: { fetchImpl, localOrigin: ws.origin, pollMs: 5 },
});

const ghCalls = async (ws) =>
  (await readFile(path.join(ws.control, "gh.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));

test("a passing quality gate accepts the pushed fix and reports its pull request", async () => {
  const ws = await makePublishWorkspace(["AAA"]);
  const sonar = fakeSonar(ws, "AAA", [{ status: "OK" }]);
  const { runId, reportPath } = await startRun(options(ws, sonar.fetchImpl));
  const runDir = path.join(ws.runsDir, runId);

  const result = await readResult(runDir, "AAA");
  assert.equal(result.status, "accepted");
  assert.equal(result.needsHuman, false);
  assert.equal(result.sonar, "SonarQube quality gate passed (PR 1)");
  assert.equal(await remoteSha(ws, "AAA"), result.commit);
  assert.match(sonar.urls[0], /^https:\/\/sonarcloud\.io\/api\/project_pull_requests\/list\?project=proj$/);
  assert.match(sonar.urls[1], /project_status\?projectKey=proj&pullRequest=1$/);

  const [list, create] = await ghCalls(ws);
  for (const call of [list, create]) {
    assert.deepEqual(call.slice(2, 8), ["--repo", REPO, "--base", "master", "--head", branchName("AAA")]);
  }
  assert.equal(create[1], "create");
  assert.ok(create.includes("Automated fix for rule javascript:S1481, made by Tirion"));
  assert.match(await readFile(reportPath, "utf8"), /\[#1\]\(https:\/\/github\.com\/me\/fork\/pull\/1\)/);
  assert.ok((await readLog(runDir)).some((e) => e.event === "publish.pr"));
});

test("a failing quality gate goes back to the fixer and the pull request is reused", async () => {
  const ws = await makePublishWorkspace(["AAA"]);
  const failed = { status: "ERROR", conditions: [{ metricKey: "new_violations", actualValue: "2", status: "ERROR" }] };
  const sonar = fakeSonar(ws, "AAA", [failed, { status: "OK" }]);
  const { runId } = await startRun(options(ws, sonar.fetchImpl));

  const result = await readResult(path.join(ws.runsDir, runId), "AAA");
  assert.equal(result.status, "accepted");
  assert.equal(result.attempts, 2);
  assert.match(result.firstRejection.join(" "), /new_violations: 2 \(ERROR\)/);
  assert.deepEqual(await tirionCalls(ws), ["AAA", "AAA"]);
  assert.equal(await remoteSha(ws, "AAA"), result.commit);
  assert.equal((await ghCalls(ws)).filter((call) => call[1] === "create").length, 1);
});

test("an analysis timeout or API error needs a human and is never reported as passed", async () => {
  const notAnalysed = async () => ({ ok: true, json: async () => ({ pullRequests: [] }) });
  const broken = async () => ({ ok: false, status: 500 });
  for (const fetchImpl of [notAnalysed, broken]) {
    const ws = await makePublishWorkspace(["AAA"]);
    const { runId, reportPath } = await startRun(options(ws, fetchImpl));

    const result = await readResult(path.join(ws.runsDir, runId), "AAA");
    assert.equal(result.status, "accepted");
    assert.equal(result.needsHuman, true);
    assert.equal(result.sonar, "tests passed, SonarQube not checked");
    const report = await readFile(reportPath, "utf8");
    assert.match(report, /SonarQube not checked \(.*\): \[#1\]\(https:/);
    assert.doesNotMatch(report, /gate passed/);
  }
});

test("an origin that is not the --repo repository is refused before anything runs", async () => {
  const ws = await makePublishWorkspace(["AAA"]);
  const real = { ...options(ws), publishDeps: {} };
  await assert.rejects(startRun(real), /Refusing to publish/);
  for (const url of ["https://github.com/upstream/fork.git", "https://example.com/me/fork.git"]) {
    await execGit(ws.target, ["remote", "set-url", "origin", url]);
    await assert.rejects(startRun(real), /Refusing to publish/);
  }
  await execGit(ws.target, ["remote", "set-url", "origin", "git@github.com:me/fork.git"]);
  await execGit(ws.target, ["remote", "set-url", "--push", "origin", ws.origin]);
  await assert.rejects(startRun(real), /Refusing to publish/);
  assert.deepEqual(await tirionCalls(ws), []);
});

test("publish settings are saved in run.json and kept by resume", async () => {
  const ws = await makePublishWorkspace(["AAA"]);
  const sonar = fakeSonar(ws, "AAA", [{ status: "OK" }]);
  const opts = options(ws, sonar.fetchImpl, { baseBranch: "trunk" });
  const { runId } = await startRun(opts);
  const run = JSON.parse(await readFile(path.join(ws.runsDir, runId, "run.json"), "utf8"));
  assert.deepEqual(run.publish, opts.publish);
  await resumeRun({ runsDir: ws.runsDir, runId, env: {}, publishDeps: opts.publishDeps });
  await assert.rejects(resumeRun({ runsDir: ws.runsDir, runId, env: {} }), /Refusing to publish/);
});

const scannerOptions = (ws, fetchImpl) => ({
  ...options(ws, fetchImpl, { scannerCommand: [process.execPath, FAKE_SCANNER, ws.control], sonarOrganization: "org" }),
  env: { SONAR_TOKEN: TOKEN },
});

const scannerCalls = async (ws) =>
  (await readFile(path.join(ws.control, "scanner.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));

test("the scanner analyses the pull request from the worktree, without the token in its arguments", async () => {
  const ws = await makePublishWorkspace(["AAA"]);
  const sonar = fakeSonar(ws, "AAA", [{ status: "OK" }]);
  const { runId } = await startRun(scannerOptions(ws, sonar.fetchImpl));
  const runDir = path.join(ws.runsDir, runId);

  const result = await readResult(runDir, "AAA");
  assert.equal(result.sonar, "SonarQube quality gate passed (PR 1)");
  const [call] = await scannerCalls(ws);
  assert.deepEqual(call.args, [
    "-Dsonar.host.url=https://sonarcloud.io",
    "-Dsonar.organization=org",
    "-Dsonar.projectKey=proj",
    "-Dsonar.sources=src",
    "-Dsonar.pullrequest.key=1",
    `-Dsonar.pullrequest.branch=${branchName("AAA")}`,
    "-Dsonar.pullrequest.base=master",
    `-Dsonar.scm.revision=${result.commit}`,
    `-Dsonar.working.directory=${path.join(runDir, "scanner", safeName("AAA"))}`,
  ]);
  assert.equal(await realpath(call.cwd), await realpath(path.join(runDir, "worktrees", safeName("AAA"))));
  assert.equal(call.hasToken, true);
});

test("a failed scan is not checked, logs the masked end of its output and skips the gate", async () => {
  const ws = await makePublishWorkspace(["AAA"]);
  await writeFile(path.join(ws.control, "scanner-fails"), "");
  const sonar = fakeSonar(ws, "AAA", []);
  const { runId } = await startRun(scannerOptions(ws, sonar.fetchImpl));
  const runDir = path.join(ws.runsDir, runId);

  const result = await readResult(runDir, "AAA");
  assert.equal(result.sonar, "tests passed, SonarQube not checked");
  assert.equal(result.needsHuman, true);
  assert.deepEqual(sonar.urls, []);
  const { error } = (await readLog(runDir)).find((e) => e.event === "publish.unchecked").detail;
  assert.match(error, /exit 2.*token=\*\*\* SCAN-END$/s);
  assert.doesNotMatch(error, /x{400}/);
  assert.doesNotMatch(await readFile(path.join(runDir, "night-shift.log.jsonl"), "utf8"), new RegExp(TOKEN));
});

test("the target's test command cannot read SONAR_TOKEN", async (t) => {
  const before = process.env.SONAR_TOKEN;
  process.env.SONAR_TOKEN = TOKEN;
  t.after(() => {
    if (before === undefined) {
      delete process.env.SONAR_TOKEN;
    } else {
      process.env.SONAR_TOKEN = before;
    }
  });
  const ws = await makeWorkspace(["AAA"]);
  const testCommand = [process.execPath, "-e", "process.exit(process.env.SONAR_TOKEN ? 1 : 0)"];
  const { runId } = await startRun({ ...options(ws), testCommand, publish: undefined });
  assert.equal((await readResult(path.join(ws.runsDir, runId), "AAA")).status, "accepted");
});

test("the CLI checks the scanner options", async () => {
  const base = ["run", "--target", ".", "--issues", "x.json", "--test-command", '["node"]'];
  const publish = [...base, "--publish", "--repo", REPO, "--sonar-project", "proj"];
  await assert.rejects(main([...publish, "--scanner-command", '["node"]']), /Missing --sonar-organization/);
  await assert.rejects(main([...publish, "--scanner-command", "node", "--sonar-organization", "o"]), /JSON array/);
  await assert.rejects(main([...base, "--scanner-command", '["node"]']), /--scanner-command needs --publish/);
});

test("the CLI requires --repo and --sonar-project with --publish", async () => {
  const base = ["run", "--target", ".", "--issues", "x.json", "--test-command", '["node"]'];
  await assert.rejects(main([...base, "--publish"]), /Missing --repo/);
  await assert.rejects(main([...base, "--publish", "--repo", REPO]), /Missing --sonar-project/);
  await assert.rejects(main([...base, "--repo", REPO]), /--repo needs --publish/);
});

test("a failed Tirion run puts the end of its output in the fix.finished error", async () => {
  const ws = await makeWorkspace(["AAA"]);
  await setMode(ws, "AAA", "good");
  const script = `process.stdout.write("x".repeat(1000) + "THE-END"); process.exit(3);`;
  const res = await execCommand(process.execPath, [
    CLI, "run", "--runs-dir", ws.runsDir, "--target", ws.target, "--issues", ws.issuesFile,
    "--test-command", JSON.stringify(NO_ERROR_TESTS),
    "--tirion-command", JSON.stringify([process.execPath, "-e", script]),
  ]);
  assert.equal(res.exitCode, 0, res.stderr);
  const runId = /Run (\S+) stopped/.exec(res.stdout)[1];
  const entry = (await readLog(path.join(ws.runsDir, runId))).find((e) => e.event === "fix.finished");
  assert.match(entry.detail.error, /x{393}THE-END$/);
  assert.doesNotMatch(entry.detail.error, /x{394}/);
});

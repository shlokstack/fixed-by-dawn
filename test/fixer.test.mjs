import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { buildTask, runFixer } from "../src/agents/fixer.mjs";
import { execGit } from "../src/util/process.mjs";
import { commitsAhead, makeIssue, makeWorkspace, setMode } from "./helpers/fixture.mjs";

async function fix(t, mode, timeoutMs = 60_000) {
  const ws = await makeWorkspace(["AAA"]);
  await setMode(ws, "AAA", mode);
  // Lets a hanging fake Tirion leave if it outlives the timeout.
  t.after(() => rm(path.join(ws.control, "mode-AAA"), { force: true }));
  const events = [];
  const base = (await execGit(ws.target, ["rev-parse", "HEAD"])).stdout.trim();
  const result = await runFixer({
    issue: makeIssue("AAA"), base, target: ws.target, runDir: path.join(ws.runsDir, "run"),
    tirionCommand: ws.tirionCommand, timeoutMs,
    logger: { log: (agent, event, issue, detail) => events.push({ event, detail }) },
  });
  return { ws, result, events };
}

test("the task tells Tirion not to run npm or lint commands", () => {
  assert.match(buildTask(makeIssue("AAA")), /Do not run npm or lint commands; the crew runs the tests after you\./);
});

test("a stopped completion recovery with changes is committed as unverified", async (t) => {
  const { ws, result, events } = await fix(t, "stopped");
  assert.equal(result.ok, true, result.error);
  assert.equal(await commitsAhead(ws, "AAA"), 1);
  const unverified = events.find((e) => e.event === "fix.unverified");
  assert.match(unverified.detail.output, /Completion recovery stopped/);
});

for (const [name, mode, timeoutMs] of [
  ["a stopped completion recovery without changes", "stopped-unchanged"],
  ["another failure with changes", "crash"],
  ["a timeout with changes and the phrase", "stopped-hang", 5000],
]) {
  test(`${name} stays a failure`, async (t) => {
    const { ws, result, events } = await fix(t, mode, timeoutMs);
    assert.equal(result.ok, false);
    assert.equal(await commitsAhead(ws, "AAA"), 0);
    assert.ok(!events.some((e) => e.event === "fix.unverified"));
  });
}

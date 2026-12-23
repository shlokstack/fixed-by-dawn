import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { runScout } from "./agents/scout.mjs";
import { writeReport } from "./agents/reporter.mjs";
import { createRunLogger } from "./log.mjs";
import { createSonarGate } from "./sonar/gate.mjs";
import { createPublishGate, verifyOrigin } from "./publish.mjs";
import { execGit } from "./util/process.mjs";
import { readJsonIfExists, writeJsonAtomic } from "./util/fs.mjs";
import { branchName, DEFAULT_TIRION_COMMAND } from "./agents/fixer.mjs";
import { finishIssue, issuePaths, runIssue } from "./workflow.mjs";

export const DEFAULT_MAX_ISSUES = 10;
export const DEFAULT_SHIFT_MAX_ISSUES = 200;
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
export const DEFAULT_POLL_MINUTES = 15;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;

const SAFE_RUN_ID = /^[A-Za-z0-9._-]+$/;

/** The run id must be one safe path segment, and the run directory must lie inside the runs directory. */
export function runDirFor(runsDir, runId) {
  if (!SAFE_RUN_ID.test(runId) || runId === "." || runId === "..") {
    throw new Error(`Invalid run id: ${JSON.stringify(runId)}`);
  }
  const root = path.resolve(runsDir);
  const runDir = path.resolve(root, runId);
  if (!runDir.startsWith(root + path.sep)) {
    throw new Error(`Run directory is outside the runs directory: ${runId}`);
  }
  return runDir;
}

function sonarFromEnv(env) {
  return {
    baseUrl: env.SONAR_HOST_URL,
    token: env.SONAR_TOKEN,
    projectKey: env.SONAR_PROJECT_KEY,
  };
}

function gateFromEnv(env) {
  const sonar = sonarFromEnv(env);
  const configured = sonar.baseUrl && sonar.projectKey;
  return createSonarGate(configured ? { mode: "cloud", ...sonar } : { mode: "none" });
}

/** The end time is fixed once, here, and saved in run.json so a resume cannot move it. */
function shiftSettings(hours, pollMinutes) {
  if (hours === undefined) {
    return {};
  }
  return { endsAt: new Date(Date.now() + hours * MS_PER_HOUR).toISOString(), pollMinutes };
}

/** Creates the run directory, scouts the queue, saves run.json. Returns the run state. */
export async function createRun({
  runsDir, target, issues, testCommand, tirionCommand = DEFAULT_TIRION_COMMAND,
  hours, pollMinutes = DEFAULT_POLL_MINUTES, paceMinutes = 0,
  maxIssues = hours === undefined ? DEFAULT_MAX_ISSUES : DEFAULT_SHIFT_MAX_ISSUES,
  maxConsecutiveFailures = DEFAULT_MAX_CONSECUTIVE_FAILURES, env = process.env,
  publish, publishDeps = {},
}) {
  if (publish) {
    await verifyOrigin({ cwd: target, repo: publish.repo, localOrigin: publishDeps.localOrigin });
  }
  const shift = shiftSettings(hours, pollMinutes);
  const runId = new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID().slice(0, 6);
  const runDir = runDirFor(runsDir, runId);
  const logger = createRunLogger(path.join(runDir, "night-shift.log.jsonl"));
  await logger.log("cli", "process.start", null, { pid: process.pid, mode: "run", ...shift });

  const { queue } = await runScout({ source: issues, sonar: sonarFromEnv(env), maxIssues, logger });
  const base = (await execGit(target, ["rev-parse", "HEAD"])).stdout.trim();
  const run = {
    runId, target: path.resolve(target), base, queue, testCommand, tirionCommand,
    maxIssues, maxConsecutiveFailures, paceMinutes, ...shift, ...(publish ? { publish } : {}),
    // Absolute, so that a resume from another directory can still poll the same file.
    issues: issues === "sonar" ? issues : path.resolve(issues),
  };
  await writeJsonAtomic(path.join(runDir, "run.json"), run);
  return { run, runDir, logger };
}

export async function loadRun({ runsDir, runId }) {
  const runDir = runDirFor(runsDir, runId);
  const run = await readJsonIfExists(path.join(runDir, "run.json"));
  if (!run) {
    throw new Error(`No run ${runId} in ${runsDir}`);
  }
  const logger = createRunLogger(path.join(runDir, "night-shift.log.jsonl"));
  return { run, runDir, logger };
}

async function recordFailure({ runDir, logger, issue, error }) {
  const outcome = {
    issueKey: issue.key, status: "failed", attempts: 1, commit: "", branch: branchName(issue.key),
    needsHuman: true, sonar: "", reasons: [String(error)], firstRejection: [],
  };
  await finishIssue({ runDir, outcome, logger });
  return outcome;
}

async function processIssue({ run, runDir, gate, logger, issue }) {
  const done = await readJsonIfExists(issuePaths(runDir, issue.key).result);
  if (done) {
    await logger.log("workflow", "issue.skipped", issue.key, { reason: "already finished", status: done.status });
    return done;
  }
  try {
    const result = await runIssue({ run, runDir, gate, logger, issue });
    const saved = await readJsonIfExists(issuePaths(runDir, issue.key).result);
    return saved ?? await recordFailure({ runDir, logger, issue, error: result.output?.error ?? result.status });
  } catch (err) {
    return recordFailure({ runDir, logger, issue, error: err.message });
  }
}

const timeLeftMs = (run) => (run.endsAt ? Date.parse(run.endsAt) - Date.now() : Infinity);

/** Waits one poll interval, or less if the end time comes first. */
const pause = (run) => sleep(Math.max(Math.min(run.pollMinutes * MS_PER_MINUTE, timeLeftMs(run)), 0));

/** Waits until `notBefore`, never past the end time. Returns true if the time is then up. */
async function holdForPace({ run, logger, issue, notBefore }) {
  const left = timeLeftMs(run);
  const due = notBefore - Date.now();
  const waitMs = Math.min(due, left);
  if (waitMs > 0) {
    await logger.log("cli", "pace.wait", issue.key, { waitMs, endsAt: run.endsAt });
    await sleep(waitMs);
  }
  // `due >= left` also covers a timer that fires a moment before the end time.
  return due >= left || timeLeftMs(run) <= 0;
}

/** Re-reads the source and appends issues not queued before, up to the run's issue limit. */
async function pollSource({ run, runDir, logger, env }) {
  if (run.queue.length >= run.maxIssues) {
    await logger.log("scout", "poll.idle", null, { reason: "issue limit reached", endsAt: run.endsAt });
    return;
  }
  let found;
  try {
    found = await runScout({
      source: run.issues, sonar: sonarFromEnv(env), logger,
      excludeKeys: run.queue.map((issue) => issue.key), maxIssues: run.maxIssues - run.queue.length,
    });
  } catch (err) {
    await logger.log("scout", "poll.failed", null, { error: err.message });
    return;
  }
  if (found.queue.length === 0) {
    await logger.log("scout", "poll.idle", null, { loaded: found.totalLoaded, endsAt: run.endsAt });
    return;
  }
  run.queue.push(...found.queue);
  await writeJsonAtomic(path.join(runDir, "run.json"), run);
}

/** Shift mode only: rests after repeated failures instead of ending the run. */
async function coolDown({ run, logger, failures }) {
  await logger.log("cli", "shift.cooldown", null, { failures, endsAt: run.endsAt });
  await pause(run);
}

/**
 * Works through the queue in order; finished issues are skipped, so this is safe to call again.
 * In shift mode it then polls for more until the end time. No issue is started after that time.
 */
async function workQueue({ run, runDir, gate, logger, env }) {
  let consecutiveFailures = 0;
  let next = 0;
  // Earliest start of the next issue. Issues finished before a resume do not move it.
  let notBefore = 0;
  for (;;) {
    for (; next < run.queue.length; next += 1) {
      const issue = run.queue[next];
      const finished = await readJsonIfExists(issuePaths(runDir, issue.key).result);
      if (!finished) {
        if (await holdForPace({ run, logger, issue, notBefore })) {
          return "time_up";
        }
        notBefore = Date.now() + (run.paceMinutes ?? 0) * MS_PER_MINUTE;
      }
      const outcome = await processIssue({ run, runDir, gate, logger, issue });
      // A resumed shift must not cool down again for failures from before the restart.
      if (!(finished && run.endsAt)) {
        consecutiveFailures = outcome.status === "accepted" ? 0 : consecutiveFailures + 1;
      }
      if (consecutiveFailures >= run.maxConsecutiveFailures) {
        if (!run.endsAt) {
          return "consecutive_failure_limit";
        }
        await coolDown({ run, logger, failures: consecutiveFailures });
        consecutiveFailures = 0;
      }
    }
    if (!run.endsAt) {
      return "queue_done";
    }
    const lastWait = timeLeftMs(run) <= run.pollMinutes * MS_PER_MINUTE;
    await pause(run);
    if (lastWait) {
      return "time_up";
    }
    await pollSource({ run, runDir, logger, env });
  }
}

async function processQueue({ run, runDir, logger, env, publishDeps }) {
  const gate = run.publish
    ? createPublishGate({ ...publishDeps, settings: run.publish, env, logger, runDir })
    : gateFromEnv(env);
  const reason = await workQueue({ run, runDir, logger, env, gate });
  await logger.log("cli", "process.stop", null, { reason });
  const reportPath = await writeReport({ runDir, runId: run.runId });
  return { reason, reportPath };
}

export async function startRun(options) {
  const { run, runDir, logger } = await createRun(options);
  const { env = process.env, publishDeps } = options;
  const result = await processQueue({ run, runDir, logger, env, publishDeps });
  return { runId: run.runId, ...result };
}

export async function resumeRun({ runsDir, runId, env = process.env, publishDeps = {} }) {
  const { run, runDir, logger } = await loadRun({ runsDir, runId });
  if (run.publish) {
    await verifyOrigin({ cwd: run.target, repo: run.publish.repo, localOrigin: publishDeps.localOrigin });
  }
  await logger.log("cli", "process.resume", null, { pid: process.pid, mode: "resume", endsAt: run.endsAt });
  const result = await processQueue({ run, runDir, logger, env, publishDeps });
  return { runId, ...result };
}

export async function reportRun({ runsDir, runId }) {
  const runDir = runDirFor(runsDir, runId);
  return writeReport({ runDir, runId });
}

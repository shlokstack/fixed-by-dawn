import { randomUUID } from "node:crypto";
import path from "node:path";
import { runScout } from "./agents/scout.mjs";
import { writeReport } from "./agents/reporter.mjs";
import { createRunLogger } from "./log.mjs";
import { createSonarGate } from "./sonar/gate.mjs";
import { execGit } from "./util/process.mjs";
import { readJsonIfExists, writeJsonAtomic } from "./util/fs.mjs";
import { DEFAULT_TIRION_COMMAND } from "./agents/fixer.mjs";
import { finishIssue, issuePaths, runIssue } from "./workflow.mjs";

export const DEFAULT_MAX_ISSUES = 10;
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;

export function runDirFor(runsDir, runId) {
  return path.join(runsDir, runId);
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

/** Creates the run directory, scouts the queue, saves run.json. Returns the run state. */
export async function createRun({
  runsDir, target, issues, testCommand, tirionCommand = DEFAULT_TIRION_COMMAND,
  maxIssues = DEFAULT_MAX_ISSUES, maxConsecutiveFailures = DEFAULT_MAX_CONSECUTIVE_FAILURES,
  env = process.env,
}) {
  const runId = new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID().slice(0, 6);
  const runDir = runDirFor(runsDir, runId);
  const logger = createRunLogger(path.join(runDir, "night-shift.log.jsonl"));
  await logger.log("cli", "process.start", null, { pid: process.pid, mode: "run" });

  const { queue } = await runScout({ source: issues, sonar: sonarFromEnv(env), maxIssues, logger });
  const base = (await execGit(target, ["rev-parse", "HEAD"])).stdout.trim();
  const run = {
    runId, target: path.resolve(target), base, queue, testCommand, tirionCommand,
    maxConsecutiveFailures,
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
    issueKey: issue.key, status: "failed", attempts: 1, commit: "", branch: `dawn/${issue.key}`,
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

/** Works through the queue in order; finished issues are skipped, so this is safe to call again. */
export async function processQueue({ run, runDir, logger, gate = gateFromEnv(process.env) }) {
  let consecutiveFailures = 0;
  let reason = "queue_done";
  for (const issue of run.queue) {
    const outcome = await processIssue({ run, runDir, gate, logger, issue });
    consecutiveFailures = outcome.status === "accepted" ? 0 : consecutiveFailures + 1;
    if (consecutiveFailures >= run.maxConsecutiveFailures) {
      reason = "consecutive_failure_limit";
      break;
    }
  }
  await logger.log("cli", "process.stop", null, { reason });
  const reportPath = await writeReport({ runDir, runId: run.runId });
  return { reason, reportPath };
}

export async function startRun(options) {
  const { run, runDir, logger } = await createRun(options);
  const result = await processQueue({ run, runDir, logger, gate: gateFromEnv(options.env ?? process.env) });
  return { runId: run.runId, ...result };
}

export async function resumeRun({ runsDir, runId, env = process.env }) {
  const { run, runDir, logger } = await loadRun({ runsDir, runId });
  await logger.log("cli", "process.resume", null, { pid: process.pid, mode: "resume" });
  const result = await processQueue({ run, runDir, logger, gate: gateFromEnv(env) });
  return { runId, ...result };
}

export async function reportRun({ runsDir, runId }) {
  const runDir = runDirFor(runsDir, runId);
  return writeReport({ runDir, runId });
}

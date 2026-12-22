import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
} from "@future-agi/omega-core";
import { execGit } from "../util/process.mjs";

export const TIRION_TIMEOUT_MS = 20 * 60 * 1000;
const OUTPUT_TAIL_CHARS = 400;
// Tirion says this when its own checks cannot run here, even if its edit is fine.
const UNVERIFIED_PHRASE = "Completion recovery stopped";
export const DEFAULT_TIRION_COMMAND = Object.freeze([
  "tirion", "--prompt", "-", "--access", "workspace", "--timeout", "1140",
]);

// Only what Tirion needs: its cost cap and, on Windows, where it finds its login.
const TIRION_ENV_NAMES = ["TIRION_SESSION_COST_CAP_USD", "LOCALAPPDATA", "APPDATA", "USERPROFILE"];
const COMMIT_IDENTITY = ["-c", "user.name=Fixed by Dawn", "-c", "user.email=fixed-by-dawn@localhost"];

/**
 * A file and branch safe name for an issue key. Keys can differ only in letter case, which Windows ignores,
 * so a hash of the exact key keeps the names apart.
 */
export function safeName(issueKey) {
  const key = String(issueKey);
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 8);
  return `${key.replace(/[^A-Za-z0-9._-]/g, "_")}-${hash}`;
}

export const branchName = (issueKey) => `dawn/${safeName(issueKey)}`;

export function tirionEnv(source = process.env) {
  const env = {};
  for (const name of TIRION_ENV_NAMES) {
    if (source[name]) {
      env[name] = source[name];
    }
  }
  return env;
}

export function buildTask(issue, reasons = []) {
  const lines = [
    "Fix exactly one small SonarQube issue in this repository. Change as little as possible.",
    "Do not edit test files and do not add dependencies.",
    "Do not run npm or lint commands; the crew runs the tests after you.",
    "Keep runtime behaviour identical: when replacing global isNaN or isFinite, use Number(x) where the argument may not already be a number.",
    `Issue key: ${issue.key}`,
    `Rule: ${issue.rule}`,
    `File: ${issue.component}${issue.line ? `:${issue.line}` : ""}`,
    `Message: ${issue.message}`,
  ];
  if (reasons.length > 0) {
    lines.push("", "Your previous attempt was rejected for these reasons, fix them:");
    lines.push(...reasons.map((reason) => `- ${reason}`));
  }
  return lines.join("\n");
}

async function branchExists(target, branch) {
  const res = await execGit(target, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
    allowFailure: true,
  });
  return res.exitCode === 0;
}

export async function ensureWorktree({ target, worktree, branch, base }) {
  if (existsSync(path.join(worktree, ".git"))) {
    return;
  }
  await execGit(target, ["worktree", "prune"]);
  if (await branchExists(target, branch)) {
    await execGit(target, ["worktree", "add", worktree, branch]);
  } else {
    await execGit(target, ["worktree", "add", "-b", branch, worktree, base]);
  }
}

async function gitOut(cwd, args) {
  return (await execGit(cwd, args)).stdout.trim();
}

// Omega encrypts its session store. The store is per process, so a throwaway key is enough
// and avoids needing a writable Omega home.
function ensureStoreKey() {
  process.env.OMEGA_STORE_KEY ??= randomBytes(32).toString("base64");
}

async function runTirion({ worktree, task, command, env, timeoutMs, storeFile }) {
  ensureStoreKey();
  const supervisor = new SubagentSupervisor({ store: new FileSubagentSessionStore(storeFile) });
  try {
    const [bin, ...args] = command;
    const profile = createShellSubagentProfile({
      id: "tirion", name: "Tirion", command: bin, args, env, timeoutMs,
    });
    const sandbox = new LocalSandbox({ mode: "local", root: worktree, inheritEnv: false });
    const session = await supervisor.start({ task, profile, sandbox });
    const done = await supervisor.wait(session.id);
    const { summary = "", stdout = "", stderr = "", exitCode } = done.result ?? {};
    const fullOutput = `${stdout}\n${stderr}`.trim();
    // "failed" only: a timed out or cancelled run is never excused.
    const unverified = done.status === "failed" && fullOutput.includes(UNVERIFIED_PHRASE);
    return { status: done.status, summary, output: fullOutput.slice(-OUTPUT_TAIL_CHARS), exitCode, unverified };
  } finally {
    supervisor.dispose();
  }
}

/**
 * Idempotent: reuses an existing worktree/branch and returns an existing fix commit
 * instead of running Tirion again. Whenever Tirion runs, the worktree is first reset to
 * the base commit, so a retry or a re-run after a crash always ends with one fix commit.
 */
export async function runFixer({
  issue, base, attempt = 1, reasons = [], target, runDir,
  tirionCommand = DEFAULT_TIRION_COMMAND, timeoutMs = TIRION_TIMEOUT_MS,
  env = tirionEnv(), logger,
}) {
  const name = safeName(issue.key);
  const branch = branchName(issue.key);
  const worktree = path.join(runDir, "worktrees", name);
  const log = (event, detail) => logger?.log("fixer", event, issue.key, detail);

  await ensureWorktree({ target, worktree, branch, base });
  const ahead = Number(await gitOut(worktree, ["rev-list", "--count", `${base}..HEAD`]));
  const dirty = (await gitOut(worktree, ["status", "--porcelain"])) !== "";
  const result = { ok: true, commit: "", branch, worktree, error: "", reused: false };

  if (attempt === 1 && ahead > 0 && !dirty) {
    result.commit = await gitOut(worktree, ["rev-parse", "HEAD"]);
    result.reused = true;
    await log("fix.finished", { attempt, commit: result.commit, reused: true });
    return result;
  }

  await log("fix.started", { attempt, branch });
  await execGit(worktree, ["reset", "--hard", base]);
  await execGit(worktree, ["clean", "-fd"]);
  const run = await runTirion({
    worktree, task: buildTask(issue, reasons), command: tirionCommand, env, timeoutMs,
    storeFile: path.join(runDir, `subagents-${process.pid}.json`),
  });
  const changed = (await gitOut(worktree, ["status", "--porcelain"])) !== "";
  const unverified = run.unverified && changed;
  if (run.status !== "succeeded" && !unverified) {
    const output = run.output ? `\nOutput (last ${OUTPUT_TAIL_CHARS} characters): ${run.output}` : "";
    Object.assign(result, { ok: false, error: `Tirion ${run.status}: ${run.summary}${output}` });
  } else if (changed) {
    if (unverified) {
      await log("fix.unverified", { attempt, output: run.output });
    }
    await execGit(worktree, ["add", "-A"]);
    const message = `fix(${issue.rule}): ${issue.message} [${issue.key}]`;
    await execGit(worktree, [...COMMIT_IDENTITY, "commit", "--no-verify", "-m", message]);
  }
  result.commit = await gitOut(worktree, ["rev-parse", "HEAD"]);
  await log("fix.finished", { attempt, commit: result.commit, ok: result.ok, error: result.error });
  return result;
}

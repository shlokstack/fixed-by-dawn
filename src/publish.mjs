import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { safeName } from "./agents/fixer.mjs";
import { createCloudSonarGate, fetchSonarPullRequests } from "./sonar/gate.mjs";
import { runScanner } from "./sonar/scanner.mjs";
import { execCommand, execGit } from "./util/process.mjs";

export const DEFAULT_SONAR_HOST = "https://sonarcloud.io";
const DEFAULT_POLL_MS = 10_000;
const GITHUB_URL = /^(?:https:\/\/(?:[^/@]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/;

/**
 * Throws unless every fetch and push URL of `origin` is the GitHub repository `repo`.
 * `localOrigin` is for tests only (never set by the CLI or the environment): one exact path accepted instead.
 */
export async function verifyOrigin({ cwd, repo, localOrigin }) {
  const urls = [];
  for (const flags of [["--all"], ["--push", "--all"]]) {
    const res = await execGit(cwd, ["remote", "get-url", ...flags, "origin"]);
    urls.push(...res.stdout.split(/\r?\n/).filter(Boolean));
  }
  const matches = (url) => (localOrigin ? url === localOrigin : GITHUB_URL.exec(url)?.[1] === repo);
  if (urls.length === 0 || !urls.every(matches)) {
    // The URL is not echoed: it can carry credentials.
    throw new Error(`Refusing to publish: the target's origin remote is not ${repo}`);
  }
}

async function push({ cwd, branch, base, commit }) {
  if (!branch.startsWith("dawn/") || branch === base) {
    throw new Error(`Refusing to push branch ${branch}`);
  }
  await execGit(cwd, ["push", "--force-with-lease", "origin", `${commit}:refs/heads/${branch}`], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
}

async function gh(ghCommand, args, cwd) {
  const [bin, ...prefix] = ghCommand;
  const res = await execCommand(bin, [...prefix, ...args], { cwd });
  if (res.exitCode !== 0) {
    throw new Error(`gh ${args[0]} ${args[1]} failed (exit ${res.exitCode}): ${res.stderr.trim().slice(-400)}`);
  }
  return res.stdout.trim();
}

/** Returns the open pull request for the branch, creating it only if there is none. */
async function ensurePullRequest({ ghCommand, repo, baseBranch }, { cwd, branch, rule }) {
  const target = ["--repo", repo, "--base", baseBranch, "--head", branch];
  const listed = await gh(ghCommand, ["pr", "list", ...target, "--state", "open", "--json", "number,url,isCrossRepository"], cwd);
  const existing = JSON.parse(listed).find((pr) => !pr.isCrossRepository);
  if (existing) {
    return { number: existing.number, url: existing.url, reused: true };
  }
  const text = `Automated fix for rule ${rule}, made by Tirion`;
  const created = await gh(ghCommand, ["pr", "create", ...target, "--title", text, "--body", `${text}.`], cwd);
  const match = /(https?:\/\/\S+\/pull\/(\d+))/.exec(created);
  if (!match) {
    throw new Error("gh pr create printed no pull request URL");
  }
  return { number: Number(match[2]), url: match[1], reused: false };
}

async function waitForAnalysis({ sonar, number, commit, waitMs, pollMs }) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const pullRequests = await fetchSonarPullRequests(sonar);
    if (pullRequests.some((pr) => String(pr.key) === String(number) && pr.commit?.sha === commit)) {
      return;
    }
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new Error(`timed out waiting for SonarQube to analyse PR ${number} at ${commit}`);
    }
    await sleep(Math.min(pollMs, left));
  }
}

/** Analyses the pull request ourselves, for projects whose automatic analysis skips pull requests. */
async function scanPullRequest({ settings, sonar, env, runDir }, { number, branch, commit, issue, worktree }) {
  await runScanner({
    command: settings.scannerCommand,
    cwd: worktree,
    env,
    properties: {
      "host.url": sonar.baseUrl,
      organization: settings.sonarOrganization,
      projectKey: sonar.projectKey,
      sources: "src",
      "pullrequest.key": number,
      "pullrequest.branch": branch,
      "pullrequest.base": settings.baseBranch,
      "scm.revision": commit,
      // Outside the worktree, so scanner files never end up in a fix.
      "working.directory": path.resolve(runDir, "scanner", safeName(issue.key)),
    },
  });
}

/**
 * The SonarQube gate for --publish: pushes the fix branch, opens or reuses its pull request
 * (scanning it if a scanner command is set) and reads the quality gate of that pull request. Never merges. Anything that stops the check
 * from completing is reported as not checked, never as passed.
 */
export function createPublishGate({ settings, env, logger, runDir, fetchImpl = fetch, localOrigin, pollMs = DEFAULT_POLL_MS }) {
  const sonar = {
    baseUrl: env.SONAR_HOST_URL || DEFAULT_SONAR_HOST,
    token: env.SONAR_TOKEN,
    projectKey: settings.sonarProject,
    fetchImpl,
  };
  const gate = createCloudSonarGate(sonar);

  return {
    mode: "publish",
    async check({ branch, commit, issue, worktree }) {
      await verifyOrigin({ cwd: worktree, repo: settings.repo, localOrigin });
      const log = (event, detail) => logger.log("publisher", event, issue.key, detail);
      let pr = "";
      try {
        await push({ cwd: worktree, branch, base: settings.baseBranch, commit });
        await log("publish.pushed", { branch, commit });
        const { number, url, reused } = await ensurePullRequest(settings, { cwd: worktree, branch, rule: issue.rule });
        pr = url;
        await log("publish.pr", { number, url, reused });
        if (settings.scannerCommand) {
          await scanPullRequest({ settings, sonar, env, runDir }, { number, branch, commit, issue, worktree });
          await log("publish.scanned", { number, commit });
        }
        await waitForAnalysis({ sonar, number, commit, waitMs: settings.sonarWaitMinutes * 60_000, pollMs });
        const result = await gate.check({ pullRequest: number });
        if (result.status === "error") {
          throw new Error(result.message);
        }
        return { ...result, message: `${result.message} (PR ${number})`, pr };
      } catch (err) {
        await log("publish.unchecked", { error: err.message, url: pr });
        return { checked: false, pr };
      }
    },
  };
}

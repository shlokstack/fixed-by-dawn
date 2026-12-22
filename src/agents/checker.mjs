import { execCommand, execGit } from "../util/process.mjs";

export const MAX_DIFF_LINES = 60;
export const SONAR_NOT_CHECKED = "tests passed, SonarQube not checked";

const TEST_FILE_PATTERNS = [
  /(^|\/)(tests?|__tests__|spec)\//i,
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  /(^|\/)test_[^/]*\.py$/i,
  /_test\.(go|py)$/i,
];

export function isTestFile(file) {
  return TEST_FILE_PATTERNS.some((pattern) => pattern.test(file));
}

export function parseNumstat(output) {
  return output.split(/\r?\n/).filter(Boolean).map((line) => {
    const [added, removed, ...rest] = line.split("\t");
    return { file: rest.join("\t"), lines: (Number(added) || 0) + (Number(removed) || 0) };
  });
}

/** The tests run code the agent edited, so they must not see the SonarQube token. */
function testEnv(source = process.env) {
  // Compared in upper case because Windows environment names ignore case.
  return Object.fromEntries(Object.entries(source).filter(([name]) => name.toUpperCase() !== "SONAR_TOKEN"));
}

function reject(reasons) {
  return { verdict: "rejected", reasons, needsHuman: false, sonar: "", tests: "" };
}

/** Independent of Fixer: looks only at the commit, the target's tests and the SonarQube gate. */
export async function runChecker({
  issue, base, commit, worktree, testCommand, gate, branch,
  maxDiffLines = MAX_DIFF_LINES, testTimeoutMs, logger,
}) {
  const verdict = await decide({ issue, base, commit, worktree, testCommand, gate, branch, maxDiffLines, testTimeoutMs });
  await logger?.log("checker", "check.verdict", issue.key, verdict);
  return verdict;
}

async function decide({ issue, base, commit, worktree, testCommand, gate, branch, maxDiffLines, testTimeoutMs }) {
  const numstat = await execGit(worktree, ["diff", "--numstat", `${base}..${commit}`]);
  const files = parseNumstat(numstat.stdout);
  if (files.length === 0) {
    return reject(["empty diff: the fix changed nothing"]);
  }
  const testFiles = files.filter((f) => isTestFile(f.file)).map((f) => f.file);
  if (testFiles.length > 0) {
    return reject([`test files changed: ${testFiles.join(", ")}`]);
  }
  const total = files.reduce((sum, f) => sum + f.lines, 0);
  if (total > maxDiffLines) {
    return reject([`diff too large: ${total} changed lines, limit ${maxDiffLines}`]);
  }

  const [command, ...args] = testCommand;
  const tests = await execCommand(command, args, { cwd: worktree, env: testEnv(), timeoutMs: testTimeoutMs });
  if (tests.exitCode !== 0) {
    const tail = `${tests.stdout}\n${tests.stderr}`.trim().split(/\r?\n/).slice(-15).join("\n");
    return reject([`tests failed (exit ${tests.exitCode}):\n${tail}`]);
  }

  const sonar = await gate.check({ branch, commit, issue, worktree });
  const extra = { tests: "passed", ...(sonar.pr ? { pr: sonar.pr } : {}) };
  if (!sonar.checked) {
    return { verdict: "accepted", reasons: [], needsHuman: true, sonar: SONAR_NOT_CHECKED, ...extra };
  }
  if (sonar.status !== "passed") {
    return { ...reject([sonar.message]), sonar: sonar.message, ...extra };
  }
  return { verdict: "accepted", reasons: [], needsHuman: false, sonar: sonar.message, ...extra };
}

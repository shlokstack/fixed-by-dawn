import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { branchName } from "../../src/agents/fixer.mjs";
import { execGit } from "../../src/util/process.mjs";
import { issuePaths } from "../../src/workflow.mjs";
import { readRunLog } from "../../src/log.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CLI = path.join(HERE, "..", "..", "src", "cli.mjs");
export const FAKE_TIRION = path.join(HERE, "fake-tirion.mjs");
export const NO_ERROR_TESTS = [process.execPath, "-e", "process.exit(0)"];

const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@localhost"];

export function makeIssue(key, severity = "MINOR") {
  return {
    key, rule: "javascript:S1481", severity, status: "OPEN",
    component: `src/${key}.js`, line: 1, message: `Remove unused variable in ${key}`,
  };
}

/** A temp workspace with a git repo that has one file per issue key, an issues fixture and a control dir. */
export async function makeWorkspace(keys) {
  const root = await mkdtemp(path.join(os.tmpdir(), "fixed-by-dawn-test-"));
  const target = path.join(root, "target");
  const control = path.join(root, "control");
  await mkdir(path.join(target, "src"), { recursive: true });
  await mkdir(control, { recursive: true });
  for (const key of keys) {
    await writeFile(path.join(target, "src", `${key}.js`), "const unused = 1;\n");
  }
  await execGit(target, ["init", "-q", "-b", "main"]);
  await execGit(target, ["add", "-A"]);
  await execGit(target, [...IDENTITY, "commit", "-q", "-m", "initial"]);
  const issuesFile = path.join(root, "issues.json");
  await writeFile(issuesFile, JSON.stringify(keys.map((key) => makeIssue(key))));
  return {
    root, target, control, issuesFile,
    runsDir: path.join(root, "runs"),
    tirionCommand: [process.execPath, FAKE_TIRION, control],
  };
}

export const setMode = (ws, key, mode) => writeFile(path.join(ws.control, `mode-${key}`), mode);

export async function tirionCalls(ws) {
  const text = await readFile(path.join(ws.control, "calls.log"), "utf8").catch(() => "");
  return text.split(/\r?\n/).filter(Boolean);
}

export async function commitsAhead(ws, key) {
  const base = (await execGit(ws.target, ["rev-parse", "HEAD"])).stdout.trim();
  const out = await execGit(ws.target, ["rev-list", "--count", `${base}..${branchName(key)}`]);
  return Number(out.stdout.trim());
}

export async function readResult(runDir, key) {
  return JSON.parse(await readFile(issuePaths(runDir, key).result, "utf8"));
}

export const readLog = (runDir) => readRunLog(path.join(runDir, "night-shift.log.jsonl"));

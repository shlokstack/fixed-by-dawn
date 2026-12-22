import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const WIN_NPM_WRAPPERS = new Set(["npm", "npx"]);

export function resolveCommand(command, args) {
  if (process.platform === "win32" && WIN_NPM_WRAPPERS.has(command)) {
    const nodeDir = path.dirname(process.execPath);
    const cliName = command === "npm" ? "npm-cli.js" : "npx-cli.js";
    const bundledCli = path.join(nodeDir, "node_modules", "npm", "bin", cliName);
    if (existsSync(bundledCli)) {
      return { command: process.execPath, args: [bundledCli, ...args] };
    }
  }
  return { command, args };
}

export async function execCommand(command, args, options = {}) {
  if (!command || typeof command !== "string") {
    throw new Error("Command must be a non-empty string");
  }
  if (!Array.isArray(args)) {
    throw new Error("Args must be an array");
  }
  const resolved = resolveCommand(command, args);
  try {
    const result = await execFileAsync(resolved.command, resolved.args, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeoutMs ?? 300_000,
      maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024,
      shell: false,
      windowsHide: true,
    });
    return {
      exitCode: 0,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  } catch (err) {
    if (typeof err.code === "number") {
      return {
        exitCode: err.code,
        stdout: err.stdout ?? "",
        stderr: err.stderr ?? "",
      };
    }
    if (err.killed || err.signal) {
      return {
        exitCode: 1,
        stdout: err.stdout ?? "",
        stderr: `${err.stderr ?? ""}\nProcess terminated (${err.signal ?? "timeout"})`.trim(),
      };
    }
    throw err;
  }
}

export async function execGit(cwd, args, options = {}) {
  const res = await execCommand("git", args, { ...options, cwd });
  if (res.exitCode !== 0 && !options.allowFailure) {
    const msg = res.stderr.trim() || res.stdout.trim() || `git ${args[0]} failed (${res.exitCode})`;
    const error = new Error(msg);
    error.exitCode = res.exitCode;
    error.stdout = res.stdout;
    error.stderr = res.stderr;
    throw error;
  }
  return res;
}

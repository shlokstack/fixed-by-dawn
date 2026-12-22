import { execCommand } from "../util/process.mjs";

const SCANNER_TIMEOUT_MS = 10 * 60 * 1000;
const OUTPUT_TAIL_CHARS = 400;

/**
 * Runs the official SonarQube scanner in `cwd`. It reads SONAR_TOKEN from `env`; the token is never
 * an argument and is masked in the output quoted by the error.
 */
export async function runScanner({ command, properties, cwd, env }) {
  const [bin, ...prefix] = command;
  const defines = Object.entries(properties).map(([name, value]) => `-Dsonar.${name}=${value}`);
  const res = await execCommand(bin, [...prefix, ...defines], { cwd, env, timeoutMs: SCANNER_TIMEOUT_MS });
  if (res.exitCode !== 0) {
    const output = `${res.stdout}\n${res.stderr}`.trim();
    // Masked before cutting, so that no part of the token survives at the edge of the tail.
    const masked = env.SONAR_TOKEN ? output.replaceAll(env.SONAR_TOKEN, "***") : output;
    throw new Error(`sonar scanner failed (exit ${res.exitCode}): ${masked.slice(-OUTPUT_TAIL_CHARS)}`);
  }
}

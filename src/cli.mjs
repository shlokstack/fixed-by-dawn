#!/usr/bin/env node
import { parseArgs } from "node:util";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { reportRun, resumeRun, startRun } from "./run.mjs";

const OPTIONS = {
  target: { type: "string" },
  issues: { type: "string" },
  "test-command": { type: "string" },
  "tirion-command": { type: "string" },
  "runs-dir": { type: "string", default: "runs" },
  run: { type: "string" },
  "max-issues": { type: "string" },
  hours: { type: "string" },
  "poll-minutes": { type: "string" },
  "pace-minutes": { type: "string" },
  publish: { type: "boolean", default: false },
  repo: { type: "string" },
  "sonar-project": { type: "string" },
  "gh-command": { type: "string" },
  "base-branch": { type: "string" },
  "sonar-wait-minutes": { type: "string" },
  "scanner-command": { type: "string" },
  "sonar-organization": { type: "string" },
};

const USAGE = `Usage:
  run --target <dir> --issues <file|sonar> --test-command <json array> [--tirion-command <json array>] [--max-issues N] [--hours N [--poll-minutes M]] [--pace-minutes M]
      [--publish --repo <owner/name> --sonar-project <key> [--gh-command <json array>] [--base-branch B] [--sonar-wait-minutes M]
       [--scanner-command <json array> --sonar-organization <key>]]
  resume --run <id>
  report --run <id>
  (all take --runs-dir <dir>, default ./runs)
  --max-issues defaults to 10, or 200 with --hours.
  --pace-minutes (default 0) is the minimum time from the start of one issue to the start of the next.
  With --hours the run stays open until the time is up: repeated failures cause a pause of one
  poll interval instead of a stop, and a reached issue limit leaves the shift idle.`;

function fail(message) {
  throw Object.assign(new Error(message), { usage: true });
}

function need(values, name) {
  return values[name] ?? fail(`Missing --${name}`);
}

function jsonArray(text, name) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail(`--${name} must be a JSON array of strings`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((x) => typeof x === "string")) {
    fail(`--${name} must be a non-empty JSON array of strings`);
  }
  return parsed;
}

function positiveNumber(text, name, max) {
  const value = Number(text);
  if (!(value > 0 && value <= max)) {
    fail(`--${name} must be a number above 0 and at most ${max}`);
  }
  return value;
}

function shiftOptions({ hours, "poll-minutes": pollMinutes }) {
  if (hours === undefined) {
    return pollMinutes === undefined ? {} : fail("--poll-minutes needs --hours");
  }
  return {
    hours: positiveNumber(hours, "hours", 168),
    ...(pollMinutes === undefined ? {} : { pollMinutes: positiveNumber(pollMinutes, "poll-minutes", 1440) }),
  };
}

function paceOptions({ "pace-minutes": text }) {
  if (text === undefined) {
    return {};
  }
  const value = Number(text);
  if (text.trim() === "" || !(value >= 0 && value <= 1440)) {
    fail("--pace-minutes must be a number from 0 to 1440");
  }
  return { paceMinutes: value };
}

const PUBLISH_ONLY = [
  "repo", "sonar-project", "gh-command", "base-branch", "sonar-wait-minutes", "scanner-command", "sonar-organization",
];

function scannerOptions(values) {
  const scanner = values["scanner-command"];
  const organization = values["sonar-organization"];
  return {
    ...(scanner === undefined ? {} : {
      scannerCommand: jsonArray(scanner, "scanner-command"),
      sonarOrganization: need(values, "sonar-organization"),
    }),
    ...(organization === undefined ? {} : { sonarOrganization: organization }),
  };
}

function publishOptions(values) {
  if (!values.publish) {
    const stray = PUBLISH_ONLY.find((name) => values[name] !== undefined);
    return stray ? fail(`--${stray} needs --publish`) : {};
  }
  const repo = need(values, "repo");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    fail("--repo must be owner/name");
  }
  const gh = values["gh-command"];
  const wait = values["sonar-wait-minutes"];
  return {
    publish: {
      repo,
      sonarProject: need(values, "sonar-project"),
      ghCommand: gh === undefined ? ["gh"] : jsonArray(gh, "gh-command"),
      baseBranch: values["base-branch"] ?? "master",
      sonarWaitMinutes: wait === undefined ? 10 : positiveNumber(wait, "sonar-wait-minutes", 1440),
      ...scannerOptions(values),
    },
  };
}

function runOptions(values) {
  const tirion = values["tirion-command"];
  return {
    runsDir: path.resolve(values["runs-dir"]),
    target: path.resolve(need(values, "target")),
    issues: need(values, "issues"),
    ...shiftOptions(values),
    ...paceOptions(values),
    ...publishOptions(values),
    testCommand: jsonArray(need(values, "test-command"), "test-command"),
    ...(tirion ? { tirionCommand: jsonArray(tirion, "tirion-command") } : {}),
    ...(values["max-issues"] ? { maxIssues: Number(values["max-issues"]) } : {}),
  };
}

export async function main(argv, out = console.log) {
  const [command, ...rest] = argv;
  const { values } = parseArgs({ args: rest, options: OPTIONS });
  const runsDir = path.resolve(values["runs-dir"]);
  if (command === "run") {
    const result = await startRun(runOptions(values));
    out(`Run ${result.runId} stopped (${result.reason}). Report: ${result.reportPath}`);
  } else if (command === "resume") {
    const result = await resumeRun({ runsDir, runId: need(values, "run") });
    out(`Run ${result.runId} stopped (${result.reason}). Report: ${result.reportPath}`);
  } else if (command === "report") {
    out(await reportRun({ runsDir, runId: need(values, "run") }));
  } else {
    fail(`Unknown command ${command ?? "(none)"}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    if (err.usage || err.code?.startsWith("ERR_PARSE_ARGS")) {
      console.error(USAGE);
    }
    process.exitCode = err.usage || err.code?.startsWith("ERR_PARSE_ARGS") ? 2 : 1;
  });
}

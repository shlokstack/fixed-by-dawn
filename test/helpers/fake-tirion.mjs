// Fake Tirion for tests: reads the task on stdin and edits files in the current worktree.
// Usage: node fake-tirion.mjs <controlDir>
// Per-issue behaviour comes from <controlDir>/mode-<key>: good (default) | bad-then-good | always-bad | hang
// | stopped (edit, exit 1) | stopped-unchanged | stopped-hang (edit, never exit) | crash (edit, exit 1)
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const controlDir = process.argv[2];
let task = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) {
  task += chunk;
}

const field = (name) => task.match(new RegExp(`^${name}: (.+)$`, "m"))?.[1] ?? "";
const key = field("Issue key");
const file = field("File").replace(/:\d+$/, "");
const retry = task.includes("previous attempt was rejected");
const modeFile = path.join(controlDir, `mode-${key}`);
const mode = existsSync(modeFile) ? readFileSync(modeFile, "utf8").trim() : "good";

appendFileSync(path.join(controlDir, "calls.log"), `${key}\n`);
writeFileSync(path.join(controlDir, `started-${key}`), String(process.pid));

if (mode === "hang") {
  // Stand in for a long Tirion run. Leave quietly once the mode file is removed, e.g. after a kill.
  while (existsSync(modeFile)) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  process.exit(0);
}

// Stand in for a Tirion run that fails, with or without having edited the file.
if (mode.startsWith("stopped") || mode === "crash") {
  if (mode !== "stopped-unchanged") {
    appendFileSync(file, `// fixed ${key}\n`);
  }
  process.stdout.write(mode === "crash" ? "boom\n" : "Completion recovery stopped\n");
  if (mode === "stopped-hang") {
    while (existsSync(modeFile)) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  process.exit(1);
}

if (mode === "always-bad" || (mode === "bad-then-good" && !retry)) {
  mkdirSync("test", { recursive: true });
  writeFileSync(path.join("test", "weakened.test.js"), "// skipped everything\n");
} else {
  appendFileSync(file, `// fixed ${key}\n`);
}

// Fake sonar-scanner for tests: `node fake-scanner.mjs <controlDir> -D...`.
// Records each call in <controlDir>/scanner.log. If <controlDir>/scanner-fails exists, it fails after
// printing the token, the way a careless scanner might.
import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";

const [controlDir, ...args] = process.argv.slice(2);
const call = { args, cwd: process.cwd(), hasToken: Boolean(process.env.SONAR_TOKEN) };
appendFileSync(path.join(controlDir, "scanner.log"), `${JSON.stringify(call)}\n`);

if (existsSync(path.join(controlDir, "scanner-fails"))) {
  process.stdout.write(`${"x".repeat(1000)} token=${process.env.SONAR_TOKEN} SCAN-END`);
  process.exit(2);
}

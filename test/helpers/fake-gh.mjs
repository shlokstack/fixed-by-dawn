// Fake gh for tests: `node fake-gh.mjs <controlDir> pr list|create ...`.
// Records every call in <controlDir>/gh.log and keeps the created pull requests in gh-prs.json.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [controlDir, ...args] = process.argv.slice(2);
appendFileSync(path.join(controlDir, "gh.log"), `${JSON.stringify(args)}\n`);

const store = path.join(controlDir, "gh-prs.json");
const prs = existsSync(store) ? JSON.parse(readFileSync(store, "utf8")) : [];
const value = (flag) => args[args.indexOf(flag) + 1];

if (args[1] === "list") {
  console.log(JSON.stringify(prs.filter((pr) => pr.head === value("--head"))));
} else {
  const number = prs.length + 1;
  const url = `https://github.com/${value("--repo")}/pull/${number}`;
  prs.push({ number, url, head: value("--head"), isCrossRepository: false });
  writeFileSync(store, JSON.stringify(prs));
  console.log(url);
}

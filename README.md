# Fixed by Dawn

**An overnight crew that fixes small code quality issues. You wake up to tested, gate-checked pull requests. Nothing is merged without you.**

Built with Tirion and [SonarQube Cloud](https://sonarcloud.io/project/overview?id=shlokstack_fixed-by-dawn) from Sonar, and [Omega](https://www.npmjs.com/package/@future-agi/omega-core) from Future AGI.

## The chore
Every codebase has a pile of two-minute fixes that nobody schedules. Each is small, but someone still has to branch,
edit, test, open a pull request and check quality. The crew does that at night and leaves the decision to a person.

## One night's results (23 December 2026)
| Target (our own fork) | Fixes accepted | Passed the SonarQube gate | Run |
|---|---|---|---|
| [mathjs](https://github.com/shlokstack/mathjs/pulls) | 73 of 73 queued | 73 | 7 hours, no input; fixing for about 6 |

Earlier runs on [validator.js](https://github.com/shlokstack/validator.js/pulls) found a bug that skipped 16 issues,
fixed before this run.

Evidence: [run log](runs/2026-12-22T21-47-29-036Z-e5249f/night-shift.log.jsonl) and
[morning report](runs/2026-12-22T21-47-29-036Z-e5249f/morning-report.md) of the mathjs run.

## How it works
| Step | Agent | What it does | Tools |
|---|---|---|---|
| 1 | **Scout** | Picks the safe issues | SonarQube |
| 2 | **Fixer** | Makes the change on its own branch | Tirion, run by Omega |
| 3 | **Checker** | Checks the diff, runs the tests, waits for the quality gate | SonarQube |
| 4 | **Reporter** | Writes a report from the log | |
| 5 | **A person** | Reviews and merges | |

If the Checker rejects a fix, it goes back to the Fixer once, with the reasons.

## Tirion: the hands
- **Built the crew.** The code under `src/` was written by Tirion from written tasks. The commit history shows the
  features it built: resumable workflow, shift mode, pacing, pull request publishing and SonarQube scanning.
- **Makes every fix.** The Fixer gives Tirion one issue (rule, file, line, message) in an isolated git worktree. The
  task goes in on standard input (`tirion --prompt -`) with workspace-only access and a time limit.
- **Gets a second chance with feedback.** If the Checker rejects a fix, its reasons go back to Tirion once.
- **Is not trusted blindly.** When Tirion's own check failed but it had made an edit, the edit is kept, logged as
  `fix.unverified`, and judged by the crew's tests and gate instead.
- **Fixed a bug we found overnight.** Issue IDs differing only in letter case collided on Windows. Tirion fixed it and
  added a regression test.

## SonarQube: the judge
- **Source of work.** Issues come from SonarQube analysis. The Scout keeps only low-severity, mechanical rules.
- **Gate on every change.** Each fix is pushed to our fork, opened as a pull request, analysed with the official
  SonarQube scanner, and accepted only if that pull request's quality gate passes.
- **Honest when it cannot check.** A failed push, scan or API call is reported as "SonarQube not checked" and left for a
  person. It is never counted as a pass.
- **Applied to ourselves.** The crew's own `main` branch passes the quality gate.
- **Careful with secrets.** The scanner reads the token from the environment. The target's test command never receives it.

## Omega: the backbone
- **Workflow per issue.** `defineWorkflow` and `AgentWorkflowRunner` run `fix -> check -> fix -> check -> record`.
- **Survives a pulled plug.** Every checkpoint is saved atomically. We closed the window while an issue was being
  scanned: `resume` skipped the finished issue, reused the open pull request and carried on.
  [Log of that test](runs/2026-12-22T13-57-07-431Z-ef42a3/night-shift.log.jsonl): look for `process.resume`, then `issue.skipped`.
- **Supervised subagent.** `SubagentSupervisor` runs Tirion as a shell subagent with a timeout and a session store.
- **Sandbox.** `LocalSandbox` is rooted in the issue's worktree and does not inherit the environment.

## Built for a long night
- **Shift mode** (`--hours`): works the queue, then keeps polling until the end time, which survives a restart.
- **Pacing** (`--pace-minutes`): spreads work to stay within model usage limits.
- **Cooldown:** after three failures in a row it waits and carries on instead of stopping.
- **Timestamped log** of every step, and a report computed from that log.
- **Guard rails:** rejects empty diffs, test-file changes and large diffs, and never merges.

## What went wrong, and what we learned
- A trial run on mathjs made lint read two sets of settings, because its work folders sat inside the clone. Tirion
  edited a lint settings file to get past it, and the gate passed it:
  [do not merge that pull request](https://github.com/shlokstack/mathjs/pull/1). A gate checks code quality, not
  whether a change belongs. The Checker should also reject config edits; it does not yet.
- Passing tests and a gate do not prove behaviour is unchanged. `Number.isNaN` and `Number.isFinite` do not convert
  their argument the way the global functions do, so review those pull requests with care.
- Keep `--runs-dir` outside the target clone.

## Use
Node 22.18 or newer, the Tirion CLI and, for publishing, the GitHub CLI and SonarScanner. Run `npm install`, then:

```
node src/cli.mjs run --target <dir> --issues <issues.json|sonar> --test-command '["npm","test"]'
     [--hours N] [--poll-minutes M] [--pace-minutes M] [--max-issues N] [--runs-dir <dir>]
     [--publish --repo owner/name --sonar-project <key> --base-branch <branch>
      --scanner-command <json array> --sonar-organization <key>]
node src/cli.mjs resume --run <runId>
node src/cli.mjs report --run <runId>
```

Settings are listed in `.env.example` and the design in [docs/SPEC.md](docs/SPEC.md). Publish only to a repository you
own. Without SonarQube settings, fixes are reported as "not checked".

## Tests
`npm test` runs 35 tests with no network and no model calls, using fake Tirion, GitHub and scanner programs.

## AI tools used
- **Tirion** (main builder and fixer), running a Claude Sonnet model. It did the hands-on coding in this project:
  - wrote the crew under `src/` from written tasks, including the resumable workflow, shift mode, pacing, pull request
    publishing and SonarQube scanning;
  - made every code fix in the target repositories, one issue at a time on its own branch;
  - reworked a fix when the Checker rejected it and sent back the reasons;
  - fixed the letter-case bug found overnight and added a regression test, in 47 seconds for $0.26;
  - ran unattended inside the crew, taking its task on standard input with workspace-only access.
- **Claude (Claude Code):** setup, review, finding bugs, helping with issues which came up during the project.

## License
MIT

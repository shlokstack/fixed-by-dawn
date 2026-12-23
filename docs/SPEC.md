# Fixed by Dawn: spec

An overnight crew of Omega agents that fixes small SonarQube issues in a target repo.
Every code change is made by Tirion (`tirion --prompt`). A change is accepted only after the
target's tests and a SonarQube check pass. A human merges. Nothing is ever auto-merged.

## Stack
Node >= 22.18, ES modules, plain JavaScript (.mjs), `node:test`. Runtime dependency:
`@future-agi/omega-core` (docs call it `@omega/core`; NEVER install from the `@omega` scope).
Must work on Windows and Linux. Spawn processes with argument arrays, never `shell: true`.

## Crew (each is its own module in src/agents/)
1. Scout: loads open issues (SonarQube Web API `/api/issues/search`, or a JSON fixture), keeps
   low-risk ones by an allowlist of rules and severity, orders them, returns a queue.
2. Fixer: makes a git worktree and branch `dawn/<issueKey>-<hash>` in the target, then runs Tirion there
   (every name built from an issue key carries a short hash of the exact key, because keys can differ only
   in letter case, which Windows file systems ignore)
   through Omega's SubagentSupervisor + createShellSubagentProfile. Timeout 20 minutes.
   Pass only the environment variables Tirion needs. Commits the change. If Tirion fails with
   "Completion recovery stopped" in its output but changed files, logs `fix.unverified`, commits
   anyway and leaves the decision to the Checker.
3. Checker: independent of Fixer. Runs the target's test command, rejects empty diffs, changes to
   test files, and diffs over a size limit, then runs the SonarQube gate. Verdict accepted or
   rejected with reasons. A rejection returns to Fixer once with the reasons, then is given up.
4. Reporter: writes runs/<runId>/morning-report.md from the log and the run's git commits. It states failures,
   restarts and what needs a human. Numbers are computed by code, never by a model.

## Orchestration
- Use Omega `defineWorkflow` + `AgentWorkflowRunner` for the per-issue flow
  (fix -> check -> record), with each agent a toolStep.
- Persist each `workflow.checkpointed` event with write-to-temp then rename. On start, resume from
  the saved checkpoint with `runner.resume`. Finished issues and steps never run again.
- The step in flight at a crash DOES run again, so every step is idempotent: Fixer reuses an
  existing branch/worktree and returns the existing commit if it is already there.
- Log every step to runs/<runId>/night-shift.log.jsonl: ISO timestamp, agent, event, issue, detail.
  Append only. Log process start, resume (with the step resumed from) and clean stop.
- Shift mode: `--hours N` keeps working through the queue, then re-polls the source every
  `--poll-minutes` until the time is up. Idle polls are logged honestly as idle. Never fabricate work.
- Pacing: `--pace-minutes M` (default 0) spaces issue starts at least M minutes apart, never waiting
  past the end time. Saved in run.json; each wait is logged as `pace.wait`.
- Limits: max issues per run (default 10, 200 in shift mode), consecutive-failure stop, and
  TIRION_SESSION_COST_CAP_USD for Tirion. A shift never ends early: the failure limit causes a
  cooldown of one poll interval, and a reached issue limit leaves it idle until the end time.

## SonarQube gate
`SonarGate` interface with two implementations: `cloud` (Web API quality gate status; for a pull
request or branch) and `none`, which reports "not checked". `none` must never be reported as passed:
the verdict is then "tests passed, SonarQube not checked" and the item is listed as needing a human.
Pushing and opening PRs happens only with an explicit `--publish` flag, off by default.

## CLI (src/cli.mjs)
`run --target <dir> --issues <file|sonar> --test-command <json array> [--hours N] [--pace-minutes M] [--publish]`,
`resume --run <id>`, `report --run <id>`.

## Tests
No network, no model calls. A fake Tirion executable (a Node script) edits files in a temporary git
repo. Required test: start a run in a child process, kill it while Fixer is in flight, resume, and
assert finished issues were not redone, each issue has exactly one fix commit, and the log shows
the resume. Also test rejection with one retry, `none` gate wording, and the scout filter.

## Secrets
Read from the environment only. `.env.example` has names without values. Never log a secret.

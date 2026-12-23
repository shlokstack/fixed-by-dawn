# Fixed by Dawn

An overnight agent crew that fixes small code quality issues, one tested branch per issue.

An overnight crew of [Omega](https://www.npmjs.com/package/@future-agi/omega-core) agents that fixes small
SonarQube issues in a target repo. Every code change is made by Tirion (`tirion --prompt`) on its own branch
`dawn/<issueKey>-<hash>` in a git worktree. A change is accepted only after the target's tests and a SonarQube check
pass. Nothing is merged, and nothing is pushed unless you pass `--publish`: a human merges. See `docs/SPEC.md`.

## Crew
- **Scout** (`src/agents/scout.mjs`): loads open issues (SonarQube API or a JSON file), keeps low-risk ones by rule and severity.
- **Fixer** (`src/agents/fixer.mjs`): worktree + branch, runs Tirion via Omega's `SubagentSupervisor` (20 minute timeout), commits.
- **Checker** (`src/agents/checker.mjs`): rejects empty diffs, test-file changes and large diffs, runs the target's tests, then the SonarQube gate.
  A rejection goes back to Fixer once with the reasons, then is given up.
- **Reporter** (`src/agents/reporter.mjs`): writes `runs/<runId>/morning-report.md` from the log only; numbers are computed by code.

Each issue runs as an Omega workflow (`fix1 -> check1 -> fix2 -> check2 -> record`). Every checkpoint is saved
atomically to `runs/<runId>/checkpoints/`, so `resume` continues where a killed process stopped. The step in flight at
the crash runs again, so Fixer is idempotent (it resets its worktree to the base commit before each Tirion run).
Everything is logged to `runs/<runId>/night-shift.log.jsonl`.

## Use
Node >= 22.18. `npm install`, then:

```
node src/cli.mjs run --target <dir> --issues <issues.json|sonar> --test-command '["npm","test"]' [--max-issues N] [--hours N [--poll-minutes M]] [--pace-minutes M] [--tirion-command '["tirion",...]']
     [--publish --repo owner/name --sonar-project <key> [--scanner-command <json array> --sonar-organization <key>]]
node src/cli.mjs resume --run <runId>
node src/cli.mjs report --run <runId>
```
All commands take `--runs-dir` (default `./runs`). `--issues sonar` reads `SONAR_HOST_URL`, `SONAR_TOKEN` and
`SONAR_PROJECT_KEY` from the environment (see `.env.example`). Without them the gate is `none`: the verdict reads
"tests passed, SonarQube not checked" and the item is listed as needing a human; it is never reported as passed.

**Publishing:** `--publish --repo owner/name --sonar-project <key>` checks each fix with SonarQube Cloud through a pull
request on your own fork. Optional: `--gh-command <json array>` (default `["gh"]`), `--base-branch` (default `master`),
`--sonar-wait-minutes` (default 10); all are saved in `run.json`. The host is `SONAR_HOST_URL` or
`https://sonarcloud.io`; `SONAR_TOKEN` is only needed for private projects. The run is refused unless the target's
`origin` is exactly that GitHub repository. After the local tests pass, the `dawn/<issueKey>-<hash>` branch is pushed
(`--force-with-lease`) and a pull request is opened, or the open one reused. A passing quality gate accepts the fix; a
failing one sends its conditions back to Fixer. If the check cannot complete (push, `gh`, API error or timeout), the
item reads "tests passed, SonarQube not checked" and needs a human. Nothing is merged.

**Own scanner:** if SonarQube Cloud's automatic analysis does not scan your pull requests, add
`--scanner-command '["node","/path/to/sonar-scanner.js"]' --sonar-organization <key>` (both saved in `run.json`).
After the pull request exists, the official scanner runs in the worktree with `-Dsonar.sources=src`, its working
directory under `runs/<runId>/scanner/`, and a 10 minute limit; then the quality gate is awaited as above. Use
absolute paths in the command. The scanner reads `SONAR_TOKEN` from the environment; the token is never passed as
an argument. A non-zero exit counts as "not checked" and the last 400 characters of output are logged.

The target's test command never gets `SONAR_TOKEN` in its environment.

**Pacing:** `--pace-minutes M` (default 0, at most 1440) keeps a shift within model usage limits: the next issue
starts no sooner than M minutes after the previous one started. Each wait is logged as `pace.wait`, never goes past
the end time, and there is none after the last queued issue without `--hours`. The setting is saved in `run.json`;
after a `resume`, issues that had already finished cause no wait.

**Shift mode:** with `--hours N` (at most 168) the run works through the queue, then re-reads the source every
`--poll-minutes` (default 15, at most 1440) until the time is up. A poll with nothing new is logged as `poll.idle`, a
failed one as `poll.failed`. The end time is saved in `run.json`, so `resume` keeps it. No issue is started or resumed
after it, but one already running is allowed to finish, so a run can end later than the end time. `--max-issues`
(default 200 in a shift, otherwise 10) counts the whole shift; once that many issues are done the shift stays open,
logging `poll.idle` at each interval, until the end time.

Without `--hours` the run stops after 3 consecutive non-accepted issues. A shift does not stop: it logs
`shift.cooldown`, waits one poll interval (never past the end time), resets the counter and continues. `TIRION_SESSION_COST_CAP_USD` is passed through to Tirion.

## Not done yet
- Without `--publish` the `cloud` gate checks the project's branch status by name.
- Neither that gate nor `--publish` has been tried against a live SonarQube or GitHub, only fakes.
- Omega prints a one-time warning that tool calls re-run on resume. That is intended: steps are idempotent instead of journaled.

## Tests
`npm test` uses `node:test`, no network and no model calls. A fake Tirion (`test/helpers/fake-tirion.mjs`) edits files in a
temporary git repo. It covers the scout filter, the `none` gate wording, rejection with one retry, killing a run
while Fixer is in flight and resuming it, and shift mode (polling, idle and failed polls, the end time across a resume).

## AI tools used
- Tirion: main builder.
- Claude: planning, setup and review.

## License
MIT

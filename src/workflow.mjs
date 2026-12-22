import path from "node:path";
import {
  AgentWorkflowRunner,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
} from "@future-agi/omega-core";
import { runChecker } from "./agents/checker.mjs";
import { branchName, runFixer, safeName } from "./agents/fixer.mjs";
import { readJsonIfExists, writeJsonAtomic } from "./util/fs.mjs";

const SPLIT = "\n";
const str = (name) => `{{${name}}}`;

export function issuePaths(runDir, issueKey) {
  const name = safeName(issueKey);
  return {
    checkpoint: path.join(runDir, "checkpoints", `${name}.json`),
    result: path.join(runDir, "results", `${name}.json`),
  };
}

function splitReasons(text) {
  return text ? text.split(SPLIT) : [];
}

/** Tools close over the run's settings; only strings travel through the workflow state. */
export function createIssueTools({ run, runDir, gate, logger }) {
  const issueByKey = new Map(run.queue.map((issue) => [issue.key, issue]));
  const issueOf = (key) => issueByKey.get(key);

  const fix = tool({
    name: "fix_issue",
    description: "Fixer: make or reuse the branch and worktree, run Tirion, commit.",
    inputSchema: { issueKey: "string", attempt: "string", priorVerdict: "string", priorCommit: "string", reasons: "string" },
    execute: async ({ issueKey, attempt, priorVerdict, priorCommit, reasons }) => {
      if (attempt === "2" && priorVerdict === "accepted") {
        return { ok: "true", commit: priorCommit, error: "", skipped: "true" };
      }
      const result = await runFixer({
        issue: issueOf(issueKey), base: run.base, attempt: Number(attempt), reasons: splitReasons(reasons),
        target: run.target, runDir, tirionCommand: run.tirionCommand, logger,
      });
      return { ok: String(result.ok), commit: result.commit, error: result.error, skipped: "false" };
    },
  });

  const check = tool({
    name: "check_fix",
    description: "Checker: diff rules, target tests, SonarQube gate.",
    inputSchema: { issueKey: "string", commit: "string", fixError: "string", priorVerdict: "string" },
    execute: async ({ issueKey, commit, fixError, priorVerdict }) => {
      if (priorVerdict === "accepted") {
        return { verdict: "skipped", reasons: "", needsHuman: "false", sonar: "", pr: "" };
      }
      const issue = issueOf(issueKey);
      const verdict = fixError
        ? { verdict: "rejected", reasons: [`fixer failed: ${fixError}`], needsHuman: false, sonar: "" }
        : await runChecker({
          issue, base: run.base, commit, branch: branchName(issueKey),
          worktree: path.join(runDir, "worktrees", safeName(issueKey)),
          testCommand: run.testCommand, gate, logger,
        });
      return {
        verdict: verdict.verdict, reasons: verdict.reasons.join(SPLIT),
        needsHuman: String(verdict.needsHuman), sonar: verdict.sonar, pr: verdict.pr ?? "",
      };
    },
  });

  const record = tool({
    name: "record_issue",
    description: "Record the final outcome of one issue.",
    inputSchema: {
      issueKey: "string", commit: "string",
      verdict1: "string", reasons1: "string", needsHuman1: "string", sonar1: "string",
      verdict2: "string", reasons2: "string", needsHuman2: "string", sonar2: "string",
      pr1: "string", pr2: "string",
    },
    execute: async (a) => {
      const retried = a.verdict2 !== "skipped";
      const last = retried
        ? { verdict: a.verdict2, reasons: a.reasons2, needsHuman: a.needsHuman2, sonar: a.sonar2 }
        : { verdict: a.verdict1, reasons: a.reasons1, needsHuman: a.needsHuman1, sonar: a.sonar1 };
      const outcome = {
        issueKey: a.issueKey,
        status: last.verdict === "accepted" ? "accepted" : "rejected",
        attempts: retried ? 2 : 1,
        commit: a.commit,
        branch: branchName(a.issueKey),
        needsHuman: last.needsHuman === "true",
        sonar: last.sonar,
        reasons: splitReasons(last.reasons),
        firstRejection: splitReasons(a.reasons1),
        // A retry that failed locally still leaves the first attempt's pull request open.
        pr: a.pr2 || a.pr1,
      };
      await finishIssue({ runDir, outcome, logger });
      return { status: outcome.status };
    },
  });

  return { fix, check, record };
}

export async function finishIssue({ runDir, outcome, logger }) {
  await writeJsonAtomic(issuePaths(runDir, outcome.issueKey).result, outcome);
  const { issueKey, ...detail } = outcome;
  await logger?.log("workflow", "issue.finished", issueKey, detail);
}

export function buildIssueWorkflow(tools) {
  const { fix, check, record } = tools;
  const key = str("input.issueKey");
  const { workflow } = defineWorkflow({
    id: "fix-issue",
    name: "Fix issue",
    steps: [
      inputStep(),
      toolStep("fix1", fix, { arguments: { issueKey: key, attempt: "1", priorVerdict: "", priorCommit: "", reasons: "" } }),
      toolStep("check1", check, {
        arguments: {
          issueKey: key, commit: str("nodes.fix1.content.commit"),
          fixError: str("nodes.fix1.content.error"), priorVerdict: "",
        },
      }),
      toolStep("fix2", fix, {
        arguments: {
          issueKey: key, attempt: "2", priorVerdict: str("nodes.check1.content.verdict"),
          priorCommit: str("nodes.fix1.content.commit"), reasons: str("nodes.check1.content.reasons"),
        },
      }),
      toolStep("check2", check, {
        arguments: {
          issueKey: key, commit: str("nodes.fix2.content.commit"),
          fixError: str("nodes.fix2.content.error"), priorVerdict: str("nodes.check1.content.verdict"),
        },
      }),
      toolStep("record", record, {
        arguments: {
          issueKey: key, commit: str("nodes.fix2.content.commit"),
          verdict1: str("nodes.check1.content.verdict"), reasons1: str("nodes.check1.content.reasons"),
          needsHuman1: str("nodes.check1.content.needsHuman"), sonar1: str("nodes.check1.content.sonar"),
          verdict2: str("nodes.check2.content.verdict"), reasons2: str("nodes.check2.content.reasons"),
          needsHuman2: str("nodes.check2.content.needsHuman"), sonar2: str("nodes.check2.content.sonar"),
          pr1: str("nodes.check1.content.pr"), pr2: str("nodes.check2.content.pr"),
        },
      }),
      outputStep("final", { inputFrom: "nodes.record.content" }),
    ],
  });
  return workflow;
}

/** Runs one issue, resuming from its saved checkpoint if there is one. */
export async function runIssue({ run, runDir, gate, logger, issue }) {
  const tools = createIssueTools({ run, runDir, gate, logger });
  const app = createOmega({ providers: [], tools: Object.values(tools) });
  const workflow = buildIssueWorkflow(tools);
  const paths = issuePaths(runDir, issue.key);
  const checkpoint = await readJsonIfExists(paths.checkpoint);

  const runner = new AgentWorkflowRunner({
    runtime: app.runtime,
    agents: [],
    onEvent: async (event) => {
      if (event.kind === "workflow.checkpointed") {
        await writeJsonAtomic(paths.checkpoint, event.checkpoint);
      }
    },
  });

  if (!checkpoint) {
    return runner.run(workflow, { input: { issueKey: issue.key } });
  }
  await logger.log("workflow", "resume", issue.key, {
    resumedFromStep: checkpoint.nextNodeIds?.[0] ?? null,
    completedSteps: checkpoint.completedNodeIds ?? [],
  });
  return runner.resume(workflow, { input: checkpoint.state.input }, { checkpoint });
}

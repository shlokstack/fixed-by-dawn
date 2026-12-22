# Omega API notes (from @future-agi/omega-core 1.9.0 types and Omega's docs)
Import everything from `@future-agi/omega-core`. Use these notes first; open a .d.ts only for a
specific question, with grep and a small line range. The dist files are very large.

```js
const app = createOmega({ providers: [], tools: [myTool] });
const myTool = tool({ name: "fix_issue", description: "...", inputSchema: { issueKey: "string" },
  execute: async ({ issueKey }) => ({ any: "json" }) });          // a throw fails the step

const { workflow } = defineWorkflow({ id: "fix-issue", name: "Fix issue", steps: [
  inputStep(),
  toolStep("fix", myTool, { arguments: { issueKey: "{{input.issueKey}}" } }),
  toolStep("check", checkTool, { arguments: { commit: "{{nodes.fix.content.commit}}" } }),
  outputStep("final", { inputFrom: "nodes.check.content" }) ] }); // no edges: steps run in order

const runner = new AgentWorkflowRunner({ runtime: app.runtime, agents: [], onEvent: async (e) => {
  if (e.kind === "workflow.checkpointed") await saveAtomically(e.checkpoint); } });
const run = await runner.run(workflow, { input });                 // run.status, run.output
const run2 = await runner.resume(workflow, { input: checkpoint.state.input }, { checkpoint });
```
- onEvent is awaited, so the checkpoint is on disk before the next step starts.
- checkpoint: { phase, superstep, completedNodeIds, nextNodeIds, state }. The resuming process must
  register the same workflow and tools: a changed graph is refused.
- With no tool journal, the tool step in flight at a crash runs again on resume. Keep it that way
  (`journal: false`) and make the steps idempotent.

```js
const supervisor = new SubagentSupervisor({ store: new FileSubagentSessionStore(file) });
const profile = createShellSubagentProfile({ id: "tirion", name: "Tirion", command, args, env, timeoutMs });
const sandbox = new LocalSandbox({ mode: "local", root: worktree, inheritEnv: false });
const s = await supervisor.start({ task, profile, sandbox });      // task text goes to stdin
const done = await supervisor.wait(s.id);  // status succeeded | failed | timed_out | cancelled
supervisor.dispose();                      // done.result has exit code and stdout/stderr previews
```
- Default timeout is only 120000 ms. `env` is the only environment added beyond PATH, HOME and temp.
- Real Tirion args: ["--prompt","-","--access","workspace","--timeout","1140"]; `-` reads stdin.
  On Windows it finds its login through LOCALAPPDATA, APPDATA and USERPROFILE: pass those too.

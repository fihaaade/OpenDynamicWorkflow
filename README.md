# Open Dynamic Workflow

A **plan → execute → audit** harness for LLM agents: a deterministic task-graph
engine wrapped in a blind audit loop.

You give it a reviewed plan — a DAG of *implement-and-audit* tasks. It runs each
task with an agent, then has an independent panel of **blind auditors** verify
the result against the task's acceptance criteria. If an audit fails, the
implementer runs again **with the findings** until the task passes or it runs
out of attempts. The engine that tracks all this is pure, deterministic, and has
no idea what an LLM is.

This is an open implementation of the "plan→execute+audit" architecture
described in [*我是如何领先 Anthropic 四个月做出 Dynamic Workflow
的*](./我是如何领先%20Anthropic%20四个月做出%20Dynamic%20Workflow%20的.pdf) — see
[How it maps to the article](#how-it-maps-to-the-article).

## Why it's built this way

The article's hard-won conclusion is that the valuable part of a "dynamic
workflow" is **not** auto-generating reusable workflows from a prompt — that's a
false need. The value is in three things, which are exactly this project's core:

1. **A deterministic state-machine engine** — graph state, dependencies, and
   audit rounds are decoupled from the LLM, persisted, and resumable.
2. **A blind audit loop** — independent auditors verify the diff against
   acceptance criteria; failures re-implement with findings.
3. **A plan that is a human-reviewed DAG** — not something the model invents
   mid-run.

So the engine and the orchestration loop are **LLM-free and fully tested**; the
model only shows up at the edge, behind a small `AgentRunner` interface.

```
                    plan (reviewed DAG)
                           │
                  ┌────────▼─────────┐        ┌──────────────────────┐
                  │   Orchestrator   │◀──────▶│  AgentRunner          │
                  │  (scheduling     │        │   • MockExecutor      │
                  │   loop, no LLM)  │        │   • AnthropicExecutor │
                  └────────┬─────────┘        └──────────────────────┘
                           │ verbs (ready / complete / resolve / fail)
                  ┌────────▼─────────┐
                  │   Engine         │  deterministic state machine
                  │  T.impl → resolve│  (pure, persisted, resumable)
                  │  → audit → settle│
                  └──────────────────┘
```

## Quick start

Requires **Node ≥ 23.6** (it strips TypeScript types natively — no build step,
no dependencies for the core).

```bash
# run the built-in example end-to-end with the deterministic mock — no install, no API key
node src/cli.ts demo

# validate a task graph
node src/cli.ts validate examples/hello.graph.json

# run the full test suite (engine + orchestrator + parsers)
npm test          # = node --test
```

To drive a workflow with a real model:

```bash
npm install @anthropic-ai/sdk
export ANTHROPIC_API_KEY=sk-ant-...
node src/cli.ts run examples/hello.graph.json --cwd /path/to/project
```

The implementer and auditors run as agentic loops with the bash tool
(`claude-opus-4-8`, adaptive thinking), so the implementer genuinely edits the
working tree and the auditors genuinely inspect it.

## The task graph

A plan compiles to a `version: 1` graph of tasks; see
[docs/plan-format.md](./docs/plan-format.md) for the full reference.

```jsonc
{
  "version": 1,
  "nodes": [
    { "id": "greeting", "name": "Create a greeting module", "deps": [],
      "acceptanceCriteria": ["src/greeting.ts exports greet(name)"], "maxAttempts": 2 },
    { "id": "tests", "name": "Test it", "deps": ["greeting"],
      "acceptanceCriteria": ["the suite passes"], "maxAttempts": 2 }
  ]
}
```

The engine explodes each task `T` into subnodes and runs them as a state
machine:

```
T.impl ──▶ T.resolve ──▶ T.audit.0 … T.audit.n ──▶ settle
   ▲                                                   │
   └──────────── any FAIL, attempts remain ────────────┘
                 (re-implement with the findings)
```

- **`T.impl`** — an implementer does the work.
- **`T.resolve`** — the audit-resolver designs a **MECE** panel of blind
  auditors for this specific change (always at least a *Technical Execution*
  baseline).
- **`T.audit.<i>`** — each auditor verifies the diff against the acceptance
  criteria, blind to the implementer's reasoning, and returns `PASS` / `FAIL`.
- **settle** — all pass → the task is `done` and dependents unblock. Any fail
  with attempts left → re-implement with the findings, re-resolve a fresh panel.
  Attempts exhausted → `failed` (non-halting; successors still proceed).

## Library use

```ts
import { runWorkflow, MockExecutor } from './src/orchestrator/index.ts';
import type { TaskGraph } from './src/engine/index.ts';

const graph: TaskGraph = { version: 1, nodes: [/* … */] };
const { report } = await runWorkflow(graph, new MockExecutor());
```

Bring your own agent runtime by implementing one method:

```ts
interface AgentRunner {
  run(req: AgentRequest): Promise<AgentResult>;
}
```

`AgentResult` is a discriminated union — `{kind:'implementer', status}`,
`{kind:'resolver', panel}`, `{kind:'auditor', verdict}` — so the orchestrator
maps it straight onto an engine verb. The shipped runners are `MockExecutor`
(deterministic, for tests/demos) and `AnthropicExecutor` (the Claude API).

## Use as a plugin (Claude Code & Codex)

The same deterministic engine ships as a plugin for **both Claude Code and
Codex**. In plugin mode the **host agent is the orchestrator** — it drives the
engine through a verb CLI (`scripts/engine-cli.ts`) and spawns the
implementer/auditor subagents itself (the amplify model), instead of the
standalone orchestrator doing it. `src/` is the single source of truth;
`node scripts/build-plugins.mjs` syncs the engine into each plugin. Both plugins
require Node ≥ 23.6 on the host.

**Claude Code**

```
/plugin marketplace add ./
/plugin install odw@open-dynamic-workflow
```

The `execute-plan` skill drives the loop and spawns subagents; the bundled
`odw:audit-resolver` agent designs each task's blind panel.

**Codex** (plugins are first-class since 2026)

```
codex plugin marketplace add ./
codex plugin add odw@open-dynamic-workflow
```

The Codex `execute-plan` skill drives the same engine, running each blind
auditor as a fresh `codex exec` context so it can't see the implementer's
reasoning.

Both skills call the identical verb CLI — the host agent loops over it:

```
engine-cli.ts  validate | init | ready | complete | resolve | fail | report | done
```

> Tested: the engine runs unchanged from inside each plugin dir, and all four
> manifests parse. The skills' host-side dispatch (subagent spawning / `codex
> exec`) is exercised live, not in the offline test suite.

## Layout

```
src/
  engine/         deterministic state machine — types, validation, core, store, Engine
  engine-cli.ts   verb CLI the plugins drive (validate/init/ready/complete/resolve/fail/report/done)
  orchestrator/   standalone scheduling loop + AgentRunner interface + MockExecutor
  agents/         prompt templates and output parsers (implementer / resolver / auditor)
  executors/      AnthropicExecutor — the only module that imports @anthropic-ai/sdk
  cli.ts          the standalone `odw` runner (run / validate / demo)
plugins/
  claude-code/    .claude-plugin/plugin.json · skills/execute-plan · agents/audit-resolver · scripts/(synced)
  codex/          .codex-plugin/plugin.json · skills/execute-plan · scripts/(synced)
scripts/
  build-plugins.mjs   syncs src/ engine into both plugins
examples/         a sample task graph
docs/             the plan format
.claude-plugin/marketplace.json      Claude Code marketplace
.agents/plugins/marketplace.json     Codex marketplace
```

Everything under `engine/`, `orchestrator/`, and `agents/` is dependency-free
and covered by `node --test`. The SDK lives behind a lazy import, so the tests,
`validate`, `--mock`, `demo`, and both plugins' engine CLI all run with nothing
installed.

## How it maps to the article

| Article (charge → amplify) | Here |
| --- | --- |
| Task dependency graph + per-task subagent | `engine/` task graph + per-task `impl.executor` |
| Plan as a reviewed DAG (not LLM-invented) | the plan format; graph is a 1:1 transcription |
| Orchestration stays interruptible in the main agent | `orchestrator/` drives agents; engine holds the truth |
| Deterministic JS execution engine | `engine/` — pure state machine, `MUST NOT track by memory` |
| Audit subagents to prevent premature "done" | `T.resolve` → blind MECE audit panel → re-implement loop |
| Cost/correctness via plan-mode review | author + validate the graph before running |

What's deliberately **not** here, per the article's "false need" verdict:
auto-generating and reusing workflows from a bare prompt. You author the plan;
the harness executes and audits it.

## Design notes

- **Non-halting failures.** A task that exhausts `maxAttempts` is logged
  `failed`, not fatal; dependents still run. The policy lives in one predicate
  (`depsSettled`) so a stricter cascade-skip is a one-line change.
- **Fail-safe parsing.** An implementer with no clear `STATUS` is treated as
  `BLOCKED`; an auditor with no clear `VERDICT` is treated as `FAIL`. Ambiguity
  never silently passes a task.
- **Resumable.** Run state is keyed by a content hash of the graph and can be
  persisted with `FileStore`; re-initializing the same graph resumes it.

## Status

Engine, orchestrator, mock runner, and prompt parsers are implemented and
tested (33 tests, `node --test`). The verb CLI is verified end-to-end across
separate processes via `FileStore`. Both the **Claude Code plugin** and the
**Codex plugin** are packaged (manifests parse; the engine runs unchanged from
inside each plugin dir) and share one engine via `scripts/build-plugins.mjs`.
The `AnthropicExecutor` is the real-model adapter — structurally complete;
exercise it with the SDK installed and a key.

Not yet built: exclusive-resource locking (computer-use/browser), bundled
external-agent driver agents (kimi), a `write-plan` skill for authoring, and a
single-file `.mjs` engine build to drop the Node ≥ 23.6 requirement on hosts.

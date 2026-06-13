# Open Dynamic Workflow

A **plan → execute → audit** harness for coding agents, shipped as a plugin for
both **Claude Code** and **Codex**.

You give it a reviewed plan — a DAG of *implement-and-audit* tasks. Your agent
implements each task, then a panel of **blind auditors** verifies the result
against the task's acceptance criteria. If an audit fails, the implementer runs
again **with the findings** until the task passes or runs out of attempts. The
engine that tracks all this is pure, deterministic, and never calls an LLM.

This is an open take on the "plan→execute+audit" idea from
[*我是如何领先 Anthropic 四个月做出 Dynamic Workflow 的*](./我是如何领先%20Anthropic%20四个月做出%20Dynamic%20Workflow%20的.pdf).

## How it works

The **host agent is the orchestrator**. It drives a deterministic engine through
a verb CLI and spawns the implementer/auditor subagents itself — the engine
holds the graph truth, the agent supplies the intelligence.

```
host agent (Claude Code / Codex)  ── the orchestrator: spawns subagents
      │  shell: validate │ init │ ready │ complete │ resolve │ fail │ report
      ▼
  engine-cli.ts   deterministic state machine, no LLM, state on disk (resumable)
```

Each task `T` is exploded into subnodes and run as a state machine:

```
T.impl ──▶ T.resolve ──▶ T.audit.0 … T.audit.n ──▶ settle
   ▲          (design a                              │
   │       blind MECE panel)                         │
   └──────── any FAIL, attempts remain ──────────────┘
             (re-implement with the findings)
```

All audits pass → the task is `done` and its dependents unblock. Any fail with
attempts left → re-implement with the findings and re-resolve a fresh panel.
Attempts exhausted → `failed` (non-halting; successors still run).

## Install & use

Both plugins require **Node ≥ 23.6** on the host (the engine is TypeScript run
via native type-stripping — no build step).

**Claude Code**

```
/plugin marketplace add ./
/plugin install odw@open-dynamic-workflow
```

With a reviewed plan, the `execute-plan` skill drives the loop and spawns
subagents; the bundled `odw:audit-resolver` agent designs each task's blind panel.

**Codex** (plugins are first-class since 2026)

```
codex plugin marketplace add ./
codex plugin add odw@open-dynamic-workflow
```

The Codex `execute-plan` skill drives the same engine, running each blind auditor
as a fresh `codex exec` context so it can't see the implementer's reasoning.

## The task graph

A plan compiles to a `version: 1` graph of tasks — see
[docs/plan-format.md](./docs/plan-format.md).

```jsonc
{ "version": 1, "nodes": [
  { "id": "greeting", "name": "Create a greeting module", "deps": [],
    "acceptanceCriteria": ["src/greeting.ts exports greet(name)"], "maxAttempts": 2 },
  { "id": "tests", "name": "Test it", "deps": ["greeting"],
    "acceptanceCriteria": ["the suite passes"], "maxAttempts": 2, "humanGate": true }
]}
```

## The engine CLI

The shared backbone both plugins drive (state persists under `--state-dir`):

```
engine-cli.ts  validate | init | ready | complete | resolve | fail | show | report | status | done
```

Try it by hand against the example:

```bash
node src/engine-cli.ts validate --graph examples/hello.graph.json
GID=$(node src/engine-cli.ts init --graph examples/hello.graph.json --state-dir .odw/state)
node src/engine-cli.ts ready --id "$GID" --state-dir .odw/state
node --test   # 16 engine tests
```

## Layout

```
src/
  engine/        deterministic state machine (types · graph · core · store · Engine) — source of truth
  engine-cli.ts  the verb CLI the host agent drives
plugins/
  claude-code/   .claude-plugin/plugin.json · skills/execute-plan · agents/audit-resolver · scripts/(synced)
  codex/         .codex-plugin/plugin.json · skills/execute-plan · scripts/(synced)
scripts/build-plugins.mjs   sync the engine into both plugins  (npm run build)
.claude-plugin/marketplace.json   ·   .agents/plugins/marketplace.json
docs/ · examples/
```

`src/` is the single source of truth; `npm run build` copies the engine into each
plugin (plugins are copied to a cache on install, so each carries its own engine).
The engine is dependency-free and covered by `node --test`.

## How it maps to the article

| Article (charge → amplify) | Here |
| --- | --- |
| Task dependency graph + per-task subagent | the task graph + per-task `impl.executor` |
| Plan as a reviewed DAG (not LLM-invented) | the plan format; the graph is a 1:1 transcription |
| Deterministic engine, orchestration in the host agent | `engine-cli` holds the truth; the skill drives it |
| Audit subagents to prevent premature "done" | `T.resolve` → blind MECE panel → re-implement loop |

Deliberately **not** here, per the article's "false need" verdict: auto-generating
and reusing workflows from a bare prompt. You author the plan; the harness
executes and audits it.

## Notes

- **Non-halting failures** — an exhausted task is logged `failed`, not fatal; the
  policy lives in one predicate (`depsSettled`).
- **Fail-safe parsing** — an implementer with no clear `STATUS` is treated as
  `BLOCKED`, an auditor with no clear `VERDICT` as `FAIL`; ambiguity never passes.
- **Resumable** — run state is keyed by a content hash of the graph; re-`init` of
  the same graph resumes it.

## Status

Engine and verb CLI implemented and tested (16 tests; the CLI verified end-to-end
across separate processes via `FileStore`). Both plugins are packaged — manifests
parse and the engine runs unchanged from inside each plugin dir. The skills'
host-side dispatch (subagent spawning / `codex exec`) is exercised live, not in
the offline suite. Not yet built: exclusive-resource locking, a `write-plan`
authoring skill, and a single-file `.mjs` engine build to drop the Node ≥ 23.6
host requirement.

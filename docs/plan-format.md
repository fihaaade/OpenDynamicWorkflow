# The plan, and how it compiles to a task graph

The harness rests on one idea from the article: **a plan is a human-reviewed
DAG, not something an LLM invents on the fly.** You (with the model's help)
write the plan, you review it, and only then does the engine execute it — with
relentless auditing.

A plan has two halves: a **design** you read, and a **task graph** the engine
runs. The task graph is a faithful, 1:1 transcription of the plan's task list —
no creativity in the conversion.

## The task graph

A `version: 1` object with a `nodes` array. Each node is one
*implement-and-audit* task:

```jsonc
{
  "version": 1,
  "nodes": [
    {
      "id": "greeting",                 // unique; [A-Za-z0-9_-]+, no '.'
      "name": "Create a greeting module",
      "deps": [],                       // task ids that must settle first
      "acceptanceCriteria": [           // independently checkable; ≥ 1
        "src/greeting.ts exports greet(name)",
        "greet('World') returns 'Hello, World!'"
      ],
      "maxAttempts": 2,                 // implement→audit rounds before giving up
      "impl": { "executor": "subagent(general-purpose)" },  // optional
      "humanGate": false                 // optional: pause for a human after audits pass
    }
  ]
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `id` | ✓ | Unique task id. No `.` — the engine reserves it for subnode ids. |
| `name` | ✓ | Short human-readable title. |
| `deps` | ✓ | Task ids that must **settle** (pass or exhaust) before this task's implementer starts. |
| `acceptanceCriteria` | ✓ | What "done" means. Every auditor checks each one against evidence. |
| `maxAttempts` | ✓ | How many implement→audit rounds before the task is logged `failed` (non-halting). |
| `impl.executor` | — | Which agent implements it. Omit → `subagent(general-purpose)`. |
| `humanGate` | — | When `true`, the run pauses for human verification after the task's auditors pass. |

The graph must be **acyclic** and every `dep` must reference a real id —
`engine-cli validate --graph <graph.json>` checks both.

## What the engine does with it

It explodes each task `T` into subnodes and runs them as a state machine:

```
T.impl ──▶ T.resolve ──▶ T.audit.0 … T.audit.n ──▶ settle
   ▲                                                   │
   └──────────── any FAIL, attempts remain ────────────┘
                 (re-implement with the findings)
```

- **`T.impl`** — the implementer does the work.
- **`T.resolve`** — the audit-resolver designs a MECE panel of *blind* auditors
  for this specific change.
- **`T.audit.<i>`** — each auditor verifies the diff against the acceptance
  criteria, blind to the implementer's reasoning.
- **settle** — all pass → the task is `done` and its dependents unblock. Any
  fail with attempts left → the implementer re-runs **with the findings** and a
  fresh panel. Attempts exhausted → the task is `failed` (logged, non-halting;
  successors still proceed).

## Authoring tips

- **Make criteria checkable.** "data looks good" is not auditable; "CSV has a
  numeric `price` column per SKU" is.
- **Split by single responsibility.** One clear goal per task, with clear
  inputs and outputs, so an auditor can judge it in isolation.
- **Use `deps` for real ordering only.** Independent tasks should *not* depend
  on each other — they run in parallel.
- **Reserve `humanGate`** for steps whose "done" needs human judgment (visual
  design, irreversible or costly actions).

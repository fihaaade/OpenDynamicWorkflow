/**
 * Open Dynamic Workflow — core types for the deterministic task-graph engine.
 *
 * The engine is the spine of the harness. It owns the DAG truth — what is ready,
 * what is done, how many attempts a task has spent — and knows nothing about LLMs.
 * The orchestrator drives agents and feeds results back through the engine's verbs.
 */

/** Only schema version 1 is supported. */
export type SchemaVersion = 1;

/**
 * Names the agent runtime that runs a subnode, in the grammar `subagent(<name>)`.
 * The engine treats it as an opaque string; the orchestrator maps it to a concrete
 * agent. A task whose `impl.executor` is omitted defaults to {@link DEFAULT_EXECUTOR}.
 */
export type Executor = string;

/** A folded, human-authored task: one "implement-and-audit" unit of work. */
export interface Task {
  /** Unique id. Must match `^[A-Za-z0-9_-]+$` — no '.', which is the subnode separator. */
  id: string;
  /** Short human-readable title. */
  name: string;
  /** Ids of tasks that must settle (done or failed) before this task's implementer may start. */
  deps: string[];
  /** Independently checkable statements that define "done". At least one. */
  acceptanceCriteria: string[];
  /** Max implement→audit attempts before the task is marked `failed` (non-halting). Integer >= 1. */
  maxAttempts: number;
  /** Implementer config. Omit (or omit `executor`) to default to {@link DEFAULT_EXECUTOR}. */
  impl?: { executor?: Executor };
  /** When true, the run pauses for human verification after this task's auditors pass. */
  humanGate?: boolean;
}

/** The folded task graph: the compiled, machine-ingested form of a human-reviewed plan. */
export interface TaskGraph {
  version: SchemaVersion;
  /** The tasks. Ids unique; every dep references an existing id; the graph is acyclic. */
  nodes: Task[];
  /** Optional opaque tokens naming gated executors this plan may use (e.g. "chrome-devtools"). */
  variable?: string[];
}

/** The three kinds of subnode the engine explodes each task into. */
export type SubnodeRole = 'impl' | 'resolve' | 'audit';

/** Lifecycle of a single subnode, as tracked by the engine (the DAG truth). */
export type SubnodeStatus = 'blocked' | 'ready' | 'done' | 'failed';

/** One exploded subnode: `<task>.impl`, `<task>.resolve`, or `<task>.audit.<i>`. */
export interface Subnode {
  id: string;
  taskId: string;
  role: SubnodeRole;
  executor: Executor;
  status: SubnodeStatus;
  /** audit subnodes only: the auditor's focus label. */
  focus?: string;
  /** audit subnodes only: the complete, ready-to-run blind-audit prompt. */
  auditPrompt?: string;
  /** audit subnodes only: the FAIL reason, collected into the next attempt's findings. */
  reason?: string;
}

/** One auditor the resolver adds to a task's panel. */
export interface PanelEntry {
  focus: string;
  executor: Executor;
  auditPrompt: string;
}

/** The auditor panel an audit-resolver emits for one task. */
export type Panel = PanelEntry[];

/** A task's lifecycle across attempts. `done`/`failed` are terminal (settled). */
export type TaskStatus = 'pending' | 'implementing' | 'auditing' | 'done' | 'failed';

/** Per-task mutable state the engine maintains across attempts. */
export interface TaskState {
  id: string;
  status: TaskStatus;
  /** 1-based current attempt. */
  attempt: number;
  maxAttempts: number;
  /** FINDINGS from the most recent failing audit round; fed to the next implementer attempt. */
  findings: string[];
}

/** The full persisted state of one run, keyed by `graphId`. Plain JSON — no Maps. */
export interface EngineState {
  graphId: string;
  version: SchemaVersion;
  salt: string;
  graph: TaskGraph;
  variable: string[];
  tasks: Record<string, TaskState>;
  subnodes: Record<string, Subnode>;
}

/** One row of the per-task report. */
export interface TaskReport {
  id: string;
  name: string;
  status: TaskStatus;
  attempt: number;
  maxAttempts: number;
  humanGate: boolean;
  audits: Array<{ id: string; focus: string; status: SubnodeStatus; reason: string }>;
}

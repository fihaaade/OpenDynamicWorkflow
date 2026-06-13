/**
 * The deterministic state machine. Pure transitions over an {@link EngineState}:
 * no IO, no LLM, no clock. Each verb mutates the state in place and returns the
 * subnodes it newly made ready, so the orchestrator can dispatch exactly the
 * delta. This is the file that encodes the implement → resolve → audit → settle
 * loop the whole harness is built around.
 */

import type {
  EngineState,
  Panel,
  Subnode,
  Task,
  TaskGraph,
  TaskReport,
} from './types.ts';
import {
  auditId,
  computeGraphId,
  explode,
  implId,
  resolveId,
} from './graph.ts';

export class EngineError extends Error {
  name = 'EngineError';
}

/** Build the initial state for a validated graph. */
export function createState(graph: TaskGraph, salt = ''): EngineState {
  const { tasks, subnodes } = explode(graph);
  return {
    graphId: computeGraphId(graph, salt),
    version: graph.version,
    salt,
    graph,
    variable: graph.variable ?? [],
    tasks,
    subnodes,
  };
}

// ---- internal accessors (defensive under noUncheckedIndexedAccess) ----------

function sub(s: EngineState, id: string): Subnode {
  const n = s.subnodes[id];
  if (!n) throw new EngineError(`no such subnode: ${id}`);
  return n;
}

function taskState(s: EngineState, id: string) {
  const t = s.tasks[id];
  if (!t) throw new EngineError(`no such task: ${id}`);
  return t;
}

function nodeOf(s: EngineState, taskId: string): Task {
  const n = s.graph.nodes.find((x) => x.id === taskId);
  if (!n) throw new EngineError(`no such task node: ${taskId}`);
  return n;
}

function auditSubnodes(s: EngineState, taskId: string): Subnode[] {
  return Object.values(s.subnodes)
    .filter((n) => n.taskId === taskId && n.role === 'audit')
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** A task is "settled" once it can no longer change — passed or exhausted. */
export function isSettled(s: EngineState, taskId: string): boolean {
  const st = taskState(s, taskId).status;
  return st === 'done' || st === 'failed';
}

function depsSettled(s: EngineState, taskId: string): boolean {
  return nodeOf(s, taskId).deps.every((d) => isSettled(s, d));
}

// ---- queries ----------------------------------------------------------------

/** The subnodes dispatchable right now, in deterministic id order. */
export function ready(s: EngineState): Subnode[] {
  return Object.values(s.subnodes)
    .filter((n) => n.status === 'ready')
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** True once every task has settled (done or failed) — the run is over. */
export function allSettled(s: EngineState): boolean {
  return Object.values(s.tasks).every((t) => t.status === 'done' || t.status === 'failed');
}

// ---- transitions ------------------------------------------------------------

/**
 * Mark an `.impl` or `.audit.<i>` subnode as completed successfully.
 * (`.resolve` completes through {@link resolve}, which also needs the panel.)
 * Returns the subnodes newly made ready.
 */
export function complete(s: EngineState, nodeId: string): Subnode[] {
  const node = sub(s, nodeId);

  if (node.role === 'impl') {
    if (node.status !== 'ready') throw new EngineError(`${nodeId} is not ready (status=${node.status})`);
    node.status = 'done';
    taskState(s, node.taskId).status = 'implementing';
    const r = sub(s, resolveId(node.taskId));
    r.status = 'ready';
    return [r];
  }

  if (node.role === 'audit') {
    if (node.status !== 'ready') throw new EngineError(`${nodeId} is not ready (status=${node.status})`);
    node.status = 'done';
    return settleRound(s, node.taskId);
  }

  throw new EngineError(`complete() is not valid for a ${node.role} subnode; use resolve() for ${nodeId}`);
}

/**
 * Apply the audit-resolver's panel to a `.resolve` subnode: register one
 * `.audit.<i>` per panel entry and make them ready. Returns the new auditors.
 */
export function resolve(s: EngineState, nodeId: string, panel: Panel): Subnode[] {
  const node = sub(s, nodeId);
  if (node.role !== 'resolve') throw new EngineError(`resolve() expects a .resolve subnode, got ${nodeId}`);
  if (node.status !== 'ready') throw new EngineError(`${nodeId} is not ready (status=${node.status})`);
  if (!Array.isArray(panel) || panel.length === 0) throw new EngineError('panel must be a non-empty array');

  node.status = 'done';
  const created: Subnode[] = [];
  panel.forEach((entry, i) => {
    if (!entry || typeof entry.focus !== 'string' || typeof entry.executor !== 'string' || typeof entry.auditPrompt !== 'string') {
      throw new EngineError(`panel[${i}] must have string focus, executor, auditPrompt`);
    }
    const aid = auditId(node.taskId, i);
    const auditor: Subnode = {
      id: aid,
      taskId: node.taskId,
      role: 'audit',
      executor: entry.executor,
      status: 'ready',
      focus: entry.focus,
      auditPrompt: entry.auditPrompt,
    };
    s.subnodes[aid] = auditor;
    created.push(auditor);
  });
  taskState(s, node.taskId).status = 'auditing';
  return created;
}

/**
 * Mark an `.audit.<i>` subnode as FAILED with a reason. Triggers a settle of the
 * task's audit round once every auditor in the round has reported.
 */
export function fail(s: EngineState, nodeId: string, reason = ''): Subnode[] {
  const node = sub(s, nodeId);
  if (node.role !== 'audit') {
    throw new EngineError(`only audit subnodes can fail; a blocked implementer is raised by the orchestrator (${nodeId})`);
  }
  if (node.status !== 'ready') throw new EngineError(`${nodeId} is not ready (status=${node.status})`);
  node.status = 'failed';
  node.reason = reason;
  return settleRound(s, node.taskId);
}

/**
 * Decide a task's fate once all its auditors have reported. All pass → the task
 * is done and dependents unblock. Any fail, attempts remaining → reopen the
 * implementer with the failing findings and re-audit from the new diff. Any
 * fail, attempts exhausted → mark the task failed (non-halting) and unblock
 * dependents anyway. Returns the subnodes newly made ready.
 */
function settleRound(s: EngineState, taskId: string): Subnode[] {
  const audits = auditSubnodes(s, taskId);
  // Wait for the whole round: only settle once every auditor is terminal.
  if (audits.length === 0 || audits.some((a) => a.status !== 'done' && a.status !== 'failed')) {
    return [];
  }

  const task = taskState(s, taskId);
  const failed = audits.filter((a) => a.status === 'failed');

  if (failed.length === 0) {
    task.status = 'done';
    task.findings = [];
    return unblockDependents(s, taskId);
  }

  if (task.attempt < task.maxAttempts) {
    // Reopen: bump the attempt, hand the next implementer the findings, and drop
    // this round's auditors so the next round re-resolves from the new diff.
    task.attempt += 1;
    task.status = 'implementing';
    task.findings = failed.map((a) => formatFinding(a));
    for (const a of audits) delete s.subnodes[a.id];
    sub(s, resolveId(taskId)).status = 'blocked';
    const impl = sub(s, implId(taskId));
    impl.status = 'ready';
    return [impl];
  }

  // Exhausted: log a failure, do not halt — dependents still proceed.
  task.status = 'failed';
  return unblockDependents(s, taskId);
}

function formatFinding(audit: Subnode): string {
  const focus = audit.focus ? `[${audit.focus}] ` : '';
  return `${focus}${audit.reason || 'audit failed without a stated reason'}`;
}

/**
 * Ready the implementers of any not-yet-started task whose dependencies have all
 * settled. A failed dependency still counts as settled (the engine is
 * non-halting), so successors proceed and the failure surfaces in the report.
 */
function unblockDependents(s: EngineState, settledTaskId: string): Subnode[] {
  const newly: Subnode[] = [];
  for (const node of s.graph.nodes) {
    if (!node.deps.includes(settledTaskId)) continue;
    if (taskState(s, node.id).status !== 'pending') continue;
    const impl = sub(s, implId(node.id));
    if (impl.status === 'blocked' && depsSettled(s, node.id)) {
      impl.status = 'ready';
      newly.push(impl);
    }
  }
  return newly.sort((a, b) => a.id.localeCompare(b.id));
}

// ---- reporting --------------------------------------------------------------

/** Per-task summary, in graph order. */
export function report(s: EngineState): TaskReport[] {
  return s.graph.nodes.map((node) => {
    const t = taskState(s, node.id);
    return {
      id: node.id,
      name: node.name,
      status: t.status,
      attempt: t.attempt,
      maxAttempts: t.maxAttempts,
      humanGate: node.humanGate === true,
      audits: auditSubnodes(s, node.id).map((a) => ({
        id: a.id,
        focus: a.focus ?? '',
        status: a.status,
        reason: a.reason ?? '',
      })),
    };
  });
}

/** Full subnode table, in id order — for debugging and `odw status`. */
export function status(s: EngineState): Subnode[] {
  return Object.values(s.subnodes).sort((a, b) => a.id.localeCompare(b.id));
}

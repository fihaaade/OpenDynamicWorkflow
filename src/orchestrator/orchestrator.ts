/**
 * The scheduling loop. It owns no graph truth — the engine does — and no model
 * smarts — the runner does. Its whole job is: ask the engine what is ready,
 * dispatch each ready subnode concurrently, and as each agent returns, fold the
 * result back into the engine and dispatch whatever that unblocked. It runs until
 * every task has settled.
 *
 * This mirrors how Claude Code's main agent drives amplify's engine, but here the
 * dispatch target is a pluggable {@link AgentRunner} instead of the CC subagent
 * tool, so the same loop runs against a mock, the Claude API, or anything else.
 */

import { Engine, MemoryStore } from '../engine/index.ts';
import type { Store, Subnode, Task, TaskGraph, TaskReport } from '../engine/index.ts';
import type { AgentRequest, AgentResult, AgentRunner, Role } from './types.ts';

export class OrchestratorError extends Error {
  name = 'OrchestratorError';
}

/** Observability events emitted as the run progresses. */
export type OrchestratorEvent =
  | { type: 'dispatch'; subnodeId: string; role: Role; taskId: string; attempt: number }
  | { type: 'result'; subnodeId: string; role: Role; taskId: string; res: AgentResult }
  | { type: 'gate'; taskId: string }
  | { type: 'done'; graphId: string };

export interface RunOptions {
  /** Where to persist run state. Defaults to an in-memory store. */
  store?: Store;
  /** Salt folded into the graph id, to distinguish otherwise-identical runs. */
  salt?: string;
  /** Max concurrently in-flight agents. Default 8. */
  concurrency?: number;
  /** Progress callback. */
  onEvent?: (e: OrchestratorEvent) => void;
  /** Called after a `humanGate` task's auditors pass, before its dependents run. */
  onHumanGate?: (task: Task) => Promise<void> | void;
  /** Notified just before a BLOCKED implementer halts the run. */
  onBlocked?: (req: AgentRequest, blockedReason: string) => void;
}

export interface RunResult {
  graphId: string;
  report: TaskReport[];
}

/** Run a task graph to completion against an agent runtime. */
export async function runWorkflow(
  graph: TaskGraph,
  runner: AgentRunner,
  opts: RunOptions = {},
): Promise<RunResult> {
  const engine = new Engine(opts.store ?? new MemoryStore());
  const graphId = engine.init(graph, opts.salt ?? '');
  const limit = Math.max(1, opts.concurrency ?? 8);

  type Settled = { node: Subnode; req: AgentRequest; res: AgentResult };
  const inflight = new Map<string, Promise<Settled>>();
  const gated = new Set<string>();

  const roleOf = (node: Subnode): Role =>
    node.role === 'impl' ? 'implementer' : node.role === 'resolve' ? 'resolver' : 'auditor';

  const buildRequest = (node: Subnode): AgentRequest => {
    const s = engine.state(graphId);
    const task = s.graph.nodes.find((n) => n.id === node.taskId);
    const ts = s.tasks[node.taskId];
    if (!task || !ts) throw new OrchestratorError(`unknown task ${node.taskId}`);
    const req: AgentRequest = {
      graphId,
      subnodeId: node.id,
      taskId: node.taskId,
      role: roleOf(node),
      executor: node.executor,
      task,
      attempt: ts.attempt,
      findings: ts.findings,
    };
    if (node.role === 'audit') {
      req.focus = node.focus ?? '';
      req.auditPrompt = node.auditPrompt ?? '';
    }
    return req;
  };

  const dispatchOne = (node: Subnode): Promise<Settled> => {
    const req = buildRequest(node);
    opts.onEvent?.({ type: 'dispatch', subnodeId: node.id, role: req.role, taskId: node.taskId, attempt: req.attempt });
    return Promise.resolve(runner.run(req)).then((res) => ({ node, req, res }));
  };

  const dispatchReady = (): void => {
    for (const node of engine.ready(graphId)) {
      if (inflight.size >= limit) break;
      if (inflight.has(node.id)) continue;
      inflight.set(node.id, dispatchOne(node));
    }
  };

  const applyResult = (req: AgentRequest, res: AgentResult): void => {
    if (res.kind === 'implementer') {
      if (res.status === 'BLOCKED') {
        opts.onBlocked?.(req, res.blockedReason);
        throw new OrchestratorError(`implementer for task "${req.taskId}" is BLOCKED: ${res.blockedReason}`);
      }
      engine.complete(graphId, req.subnodeId);
    } else if (res.kind === 'resolver') {
      engine.resolve(graphId, req.subnodeId, res.panel);
    } else if (res.verdict === 'PASS') {
      engine.complete(graphId, req.subnodeId);
    } else {
      engine.fail(graphId, req.subnodeId, res.findings);
    }
    opts.onEvent?.({ type: 'result', subnodeId: req.subnodeId, role: req.role, taskId: req.taskId, res });
  };

  const handleGates = async (): Promise<void> => {
    if (!opts.onHumanGate) return;
    const s = engine.state(graphId);
    for (const t of engine.report(graphId)) {
      if (t.status === 'done' && t.humanGate && !gated.has(t.id)) {
        gated.add(t.id);
        const task = s.graph.nodes.find((n) => n.id === t.id);
        if (!task) continue;
        opts.onEvent?.({ type: 'gate', taskId: t.id });
        await opts.onHumanGate(task);
      }
    }
  };

  dispatchReady();
  while (inflight.size > 0) {
    const settled = await Promise.race(inflight.values());
    inflight.delete(settled.node.id);
    applyResult(settled.req, settled.res);
    await handleGates();
    dispatchReady();
  }

  if (!engine.done(graphId)) {
    throw new OrchestratorError('run stalled: nothing in flight but tasks remain incomplete');
  }
  opts.onEvent?.({ type: 'done', graphId });
  return { graphId, report: engine.report(graphId) };
}

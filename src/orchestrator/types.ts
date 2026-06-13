/**
 * The boundary between the LLM-free harness and the agents that do the work.
 *
 * The orchestrator turns each ready subnode into an {@link AgentRequest} and asks
 * an {@link AgentRunner} to run it; the runner returns a structured
 * {@link AgentResult}, which the orchestrator maps back onto an engine verb. Every
 * agent runtime — a mock, the Claude API, Claude Code subagents — is just an
 * AgentRunner. The engine and orchestrator never see a model.
 */

import type { Executor, Panel, Task } from '../engine/index.ts';

/** What an agent is being asked to do, derived from the subnode's role. */
export type Role = 'implementer' | 'resolver' | 'auditor';

/** One unit of work handed to an agent runtime. */
export interface AgentRequest {
  graphId: string;
  /** The engine subnode id this request fulfils (e.g. `build.audit.0`). */
  subnodeId: string;
  taskId: string;
  role: Role;
  /** The `subagent(...)` token the runtime should map to a concrete agent. */
  executor: Executor;
  /** The folded task: name, acceptance criteria, deps, human gate. */
  task: Task;
  /** 1-based attempt number for this task. */
  attempt: number;
  /** Findings from the previous failed audit round — given to the implementer to fix. */
  findings: string[];
  /** auditor only: the focus label of this panel slot. */
  focus?: string;
  /** auditor only: the complete, ready-to-run blind-audit prompt. */
  auditPrompt?: string;
}

/**
 * The structured outcome of an agent run. A discriminated union the orchestrator
 * maps onto `complete` / `resolve` / `fail`. Producing this from raw model output
 * is the runtime's job, not the orchestrator's.
 */
export type AgentResult =
  | { kind: 'implementer'; status: 'COMPLETE'; summary?: string; changedFiles?: string[] }
  | { kind: 'implementer'; status: 'BLOCKED'; blockedReason: string }
  | { kind: 'resolver'; panel: Panel }
  | { kind: 'auditor'; verdict: 'PASS' }
  | { kind: 'auditor'; verdict: 'FAIL'; findings: string };

/** A pluggable agent runtime. */
export interface AgentRunner {
  run(req: AgentRequest): Promise<AgentResult>;
}

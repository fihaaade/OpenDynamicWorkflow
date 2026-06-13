/**
 * A deterministic, model-free AgentRunner for tests and demos. It lets a test
 * script exactly how each role behaves — panel size, per-attempt verdicts, a
 * blocked implementer — so the whole implement → audit → reopen loop can be
 * exercised without an LLM. Every call is recorded in {@link MockExecutor.calls}.
 */

import { parseSubnodeId } from '../engine/index.ts';
import type { Panel } from '../engine/index.ts';
import type { AgentRequest, AgentResult, AgentRunner } from './types.ts';

export interface MockConfig {
  /** Auditors in a task's panel. Default: 1. */
  panelSize?: (taskId: string) => number;
  /** Verdict for one auditor. Default: always PASS. Attempt-aware, so a task can fail once then pass. */
  verdict?: (taskId: string, attempt: number, auditIndex: number) => 'PASS' | 'FAIL';
  /** Whether the implementer reports BLOCKED. Default: never. */
  blocked?: (taskId: string, attempt: number) => boolean;
  /** Side-channel for tests to observe call ordering. */
  onCall?: (req: AgentRequest) => void;
}

export class MockExecutor implements AgentRunner {
  readonly calls: AgentRequest[] = [];
  private readonly cfg: MockConfig;

  constructor(cfg: MockConfig = {}) {
    this.cfg = cfg;
  }

  /** Count recorded calls of a role for a task — handy in assertions. */
  countCalls(role: AgentRequest['role'], taskId: string): number {
    return this.calls.filter((c) => c.role === role && c.taskId === taskId).length;
  }

  async run(req: AgentRequest): Promise<AgentResult> {
    this.calls.push(req);
    this.cfg.onCall?.(req);

    if (req.role === 'implementer') {
      if (this.cfg.blocked?.(req.taskId, req.attempt) === true) {
        return { kind: 'implementer', status: 'BLOCKED', blockedReason: `mock blocked ${req.taskId}` };
      }
      return { kind: 'implementer', status: 'COMPLETE', summary: `implemented ${req.taskId}`, changedFiles: [] };
    }

    if (req.role === 'resolver') {
      const n = Math.max(1, this.cfg.panelSize?.(req.taskId) ?? 1);
      const panel: Panel = Array.from({ length: n }, (_, i) => ({
        focus: i === 0 ? 'Technical Execution' : `focus-${i}`,
        executor: 'subagent(general-purpose)',
        auditPrompt: `blind audit ${req.taskId} #${i}`,
      }));
      return { kind: 'resolver', panel };
    }

    // auditor
    const idx = parseSubnodeId(req.subnodeId).index ?? 0;
    const v = this.cfg.verdict?.(req.taskId, req.attempt, idx) ?? 'PASS';
    return v === 'PASS'
      ? { kind: 'auditor', verdict: 'PASS' }
      : { kind: 'auditor', verdict: 'FAIL', findings: `mock FAIL ${req.taskId} attempt ${req.attempt} #${idx}` };
  }
}

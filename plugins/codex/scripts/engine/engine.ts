/**
 * The Store-backed engine: a thin, persistent wrapper over the pure transitions
 * in `core.ts`. Every verb loads the run state, applies one transition, saves,
 * and returns the newly-ready delta. This is what the CLI drives; the
 * orchestrator can use it too, or call the pure core directly on an in-memory
 * state for speed.
 */

import { computeGraphId, validateGraph } from './graph.ts';
import {
  EngineError,
  allSettled,
  complete,
  createState,
  fail as failCore,
  ready,
  report,
  resolve,
  status,
} from './core.ts';
import type { Store } from './store.ts';
import type { EngineState, Panel, Subnode, TaskGraph, TaskReport } from './types.ts';

export class Engine {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /**
   * Validate, explode, and persist a graph; return its graphId. Re-initializing
   * an identical graph resumes the existing run instead of resetting it.
   */
  init(graph: TaskGraph, salt = ''): string {
    const errors = validateGraph(graph);
    if (errors.length > 0) {
      throw new EngineError(`invalid task graph:\n  - ${errors.join('\n  - ')}`);
    }
    const graphId = computeGraphId(graph, salt);
    if (this.store.load(graphId) !== undefined) return graphId;
    this.store.save(createState(graph, salt));
    return graphId;
  }

  /** Subnodes dispatchable right now. */
  ready(graphId: string): Subnode[] {
    return ready(this.load(graphId));
  }

  /** Mark an `.impl` or `.audit.<i>` subnode done; persist; return new ready set. */
  complete(graphId: string, nodeId: string): Subnode[] {
    return this.mutate(graphId, (s) => complete(s, nodeId));
  }

  /** Register an audit panel on a `.resolve` subnode; persist; return new auditors. */
  resolve(graphId: string, nodeId: string, panel: Panel): Subnode[] {
    return this.mutate(graphId, (s) => resolve(s, nodeId, panel));
  }

  /** Fail an `.audit.<i>` subnode; persist; return what the settle made ready. */
  fail(graphId: string, nodeId: string, reason = ''): Subnode[] {
    return this.mutate(graphId, (s) => failCore(s, nodeId, reason));
  }

  /** Per-task report. */
  report(graphId: string): TaskReport[] {
    return report(this.load(graphId));
  }

  /** Full subnode table. */
  status(graphId: string): Subnode[] {
    return status(this.load(graphId));
  }

  /** True once every task has settled. */
  done(graphId: string): boolean {
    return allSettled(this.load(graphId));
  }

  /** Read the raw state (e.g. for the orchestrator to inspect findings/gates). */
  state(graphId: string): EngineState {
    return this.load(graphId);
  }

  private load(graphId: string): EngineState {
    const s = this.store.load(graphId);
    if (!s) throw new EngineError(`no run state for graphId ${graphId} (run init first)`);
    return s;
  }

  private mutate(graphId: string, fn: (s: EngineState) => Subnode[]): Subnode[] {
    const s = this.load(graphId);
    const out = fn(s);
    this.store.save(s);
    return out;
  }
}

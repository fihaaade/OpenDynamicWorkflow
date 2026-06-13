/**
 * Graph utilities: validation, acyclicity, explosion into subnodes, and the
 * content-addressed graph id. Pure and LLM-free.
 */

import { createHash } from 'node:crypto';
import type { Subnode, SubnodeRole, Task, TaskGraph, TaskState } from './types.ts';

/** The reserved separator between a task id and its subnode role. */
export const SEP = '.';
/** Implementer executor used when a task does not specify one. */
export const DEFAULT_EXECUTOR = 'subagent(general-purpose)';
/** Executor that designs a task's blind-audit panel (the `.resolve` subnode). */
export const RESOLVER_EXECUTOR = 'subagent(audit-resolver)';

const ID_RE = /^[A-Za-z0-9_-]+$/;
const EXECUTOR_RE = /^subagent\([A-Za-z0-9:_-]+\)$/;

export const implId = (taskId: string): string => `${taskId}${SEP}impl`;
export const resolveId = (taskId: string): string => `${taskId}${SEP}resolve`;
export const auditId = (taskId: string, i: number): string => `${taskId}${SEP}audit${SEP}${i}`;

/** Split a subnode id back into its task id, role, and (for audits) panel index. */
export function parseSubnodeId(id: string): { taskId: string; role: SubnodeRole; index?: number } {
  const firstDot = id.indexOf(SEP);
  if (firstDot < 0) throw new Error(`unparseable subnode id: ${id}`);
  const taskId = id.slice(0, firstDot);
  const rest = id.slice(firstDot + 1);
  if (rest === 'impl') return { taskId, role: 'impl' };
  if (rest === 'resolve') return { taskId, role: 'resolve' };
  if (rest.startsWith(`audit${SEP}`)) {
    const index = Number(rest.slice(`audit${SEP}`.length));
    if (!Number.isInteger(index) || index < 0) throw new Error(`unparseable audit index in: ${id}`);
    return { taskId, role: 'audit', index };
  }
  throw new Error(`unparseable subnode id: ${id}`);
}

/**
 * Validate an untrusted value as a TaskGraph. Returns a list of human-readable
 * errors; an empty list means the graph is well-formed and acyclic.
 */
export function validateGraph(graph: unknown): string[] {
  const errors: string[] = [];
  if (typeof graph !== 'object' || graph === null || Array.isArray(graph)) {
    return ['graph must be an object'];
  }
  const g = graph as Record<string, unknown>;

  if (g['version'] !== 1) errors.push('version must be 1');

  if (!Array.isArray(g['nodes'])) {
    errors.push('nodes must be an array');
    return errors;
  }
  const nodes = g['nodes'] as unknown[];
  if (nodes.length === 0) errors.push('nodes must be non-empty');

  if (g['variable'] !== undefined) {
    if (!Array.isArray(g['variable']) || !g['variable'].every((v) => typeof v === 'string')) {
      errors.push('variable, if present, must be an array of strings');
    }
  }

  const ids = new Set<string>();
  for (let i = 0; i < nodes.length; i++) {
    const where = `nodes[${i}]`;
    const n = nodes[i];
    if (typeof n !== 'object' || n === null || Array.isArray(n)) {
      errors.push(`${where} must be an object`);
      continue;
    }
    const node = n as Record<string, unknown>;

    const id = node['id'];
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      errors.push(`${where}.id must match ${ID_RE} (no '.')`);
    } else if (ids.has(id)) {
      errors.push(`${where}.id duplicate: ${id}`);
    } else {
      ids.add(id);
    }

    if (typeof node['name'] !== 'string' || node['name'].length === 0) {
      errors.push(`${where}.name must be a non-empty string`);
    }

    if (!Array.isArray(node['deps']) || !node['deps'].every((d) => typeof d === 'string')) {
      errors.push(`${where}.deps must be an array of task-id strings`);
    }

    const ac = node['acceptanceCriteria'];
    if (!Array.isArray(ac) || ac.length === 0 || !ac.every((c) => typeof c === 'string' && c.length > 0)) {
      errors.push(`${where}.acceptanceCriteria must be a non-empty array of non-empty strings`);
    }

    const ma = node['maxAttempts'];
    if (typeof ma !== 'number' || !Number.isInteger(ma) || ma < 1) {
      errors.push(`${where}.maxAttempts must be an integer >= 1`);
    }

    const impl = node['impl'];
    if (impl !== undefined) {
      if (typeof impl !== 'object' || impl === null || Array.isArray(impl)) {
        errors.push(`${where}.impl must be an object`);
      } else {
        const ex = (impl as Record<string, unknown>)['executor'];
        if (ex !== undefined && (typeof ex !== 'string' || !EXECUTOR_RE.test(ex))) {
          errors.push(`${where}.impl.executor must match ${EXECUTOR_RE}`);
        }
      }
    }

    if (node['humanGate'] !== undefined && typeof node['humanGate'] !== 'boolean') {
      errors.push(`${where}.humanGate, if present, must be a boolean`);
    }
  }

  // Dependency references must resolve to known ids.
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i] as Record<string, unknown>;
    const deps = node['deps'];
    if (!Array.isArray(deps)) continue;
    for (const d of deps) {
      if (typeof d === 'string' && !ids.has(d)) {
        errors.push(`nodes[${i}].deps references unknown task id: ${d}`);
      }
      if (d === node['id']) errors.push(`nodes[${i}] depends on itself`);
    }
  }

  // Acyclicity — only meaningful once references are sane.
  if (errors.length === 0) {
    const cycle = findCycle(nodes as Task[]);
    if (cycle) errors.push(`dependency cycle: ${cycle.join(' -> ')}`);
  }

  return errors;
}

/** Return a cycle as an id path (e.g. `[a, b, a]`), or null if the graph is acyclic. */
export function findCycle(nodes: Task[]): string[] | null {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map<string, number>(nodes.map((n) => [n.id, WHITE]));
  const stack: string[] = [];

  function visit(id: string): string[] | null {
    color.set(id, GRAY);
    stack.push(id);
    for (const dep of byId.get(id)?.deps ?? []) {
      const c = color.get(dep) ?? WHITE;
      if (c === GRAY) return [...stack.slice(stack.indexOf(dep)), dep];
      if (c === WHITE) {
        const found = visit(dep);
        if (found) return found;
      }
    }
    stack.pop();
    color.set(id, BLACK);
    return null;
  }

  for (const n of nodes) {
    if ((color.get(n.id) ?? WHITE) === WHITE) {
      const found = visit(n.id);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Explode a validated graph into its initial subnodes and task states. Each task
 * gets an `.impl` (ready iff it has no deps) and a blocked `.resolve`; the
 * `.audit.<i>` subnodes are created later, at runtime, from the resolver's panel.
 */
export function explode(graph: TaskGraph): {
  tasks: Record<string, TaskState>;
  subnodes: Record<string, Subnode>;
} {
  const tasks: Record<string, TaskState> = {};
  const subnodes: Record<string, Subnode> = {};

  for (const node of graph.nodes) {
    tasks[node.id] = {
      id: node.id,
      status: 'pending',
      attempt: 1,
      maxAttempts: node.maxAttempts,
      findings: [],
    };

    const executor = node.impl?.executor ?? DEFAULT_EXECUTOR;
    subnodes[implId(node.id)] = {
      id: implId(node.id),
      taskId: node.id,
      role: 'impl',
      executor,
      status: node.deps.length === 0 ? 'ready' : 'blocked',
    };
    subnodes[resolveId(node.id)] = {
      id: resolveId(node.id),
      taskId: node.id,
      role: 'resolve',
      executor: RESOLVER_EXECUTOR,
      status: 'blocked',
    };
  }

  return { tasks, subnodes };
}

/** Deterministic JSON serialization with sorted object keys. */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(',')}}`;
}

/**
 * Content-addressed id of a folded graph (+ optional salt). Identical graphs hash
 * to the same id, so re-`init` resumes; distinct graphs get distinct state.
 */
export function computeGraphId(graph: TaskGraph, salt = ''): string {
  const h = createHash('sha256');
  h.update(canonicalize(graph));
  if (salt) h.update(` salt:${salt}`);
  return h.digest('hex').slice(0, 16);
}

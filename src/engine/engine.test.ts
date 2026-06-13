import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  Engine,
  MemoryStore,
  allSettled,
  complete,
  computeGraphId,
  createState,
  fail,
  parseSubnodeId,
  ready,
  report,
  resolve,
  validateGraph,
} from './index.ts';
import type { Panel, TaskGraph } from './index.ts';

// ---- fixtures ---------------------------------------------------------------

/** Two tasks: b depends on a. */
function twoTaskGraph(maxAttempts = 2): TaskGraph {
  return {
    version: 1,
    nodes: [
      { id: 'a', name: 'Task A', deps: [], acceptanceCriteria: ['a is correct'], maxAttempts },
      { id: 'b', name: 'Task B', deps: ['a'], acceptanceCriteria: ['b is correct'], maxAttempts },
    ],
  };
}

function panel(n: number): Panel {
  return Array.from({ length: n }, (_, i) => ({
    focus: `f${i}`,
    executor: 'subagent(general-purpose)',
    auditPrompt: `audit prompt ${i}`,
  }));
}

const ids = (subnodes: { id: string }[]): string[] => subnodes.map((s) => s.id);

// ---- validation -------------------------------------------------------------

test('validateGraph accepts a well-formed graph', () => {
  assert.deepEqual(validateGraph(twoTaskGraph()), []);
});

test('validateGraph rejects malformed graphs', () => {
  assert.ok(validateGraph({ version: 2, nodes: [] }).length > 0, 'bad version + empty');
  assert.ok(validateGraph({ version: 1, nodes: [] }).some((e) => e.includes('non-empty')));
  assert.ok(
    validateGraph({ version: 1, nodes: [{ id: 'a.b', name: 'x', deps: [], acceptanceCriteria: ['c'], maxAttempts: 1 }] })
      .some((e) => e.includes('id must match')),
    'id with dot rejected',
  );
  assert.ok(
    validateGraph({
      version: 1,
      nodes: [
        { id: 'a', name: 'x', deps: [], acceptanceCriteria: ['c'], maxAttempts: 1 },
        { id: 'a', name: 'y', deps: [], acceptanceCriteria: ['c'], maxAttempts: 1 },
      ],
    }).some((e) => e.includes('duplicate')),
    'duplicate id rejected',
  );
  assert.ok(
    validateGraph({ version: 1, nodes: [{ id: 'a', name: 'x', deps: ['ghost'], acceptanceCriteria: ['c'], maxAttempts: 1 }] })
      .some((e) => e.includes('unknown task id')),
    'dangling dep rejected',
  );
  assert.ok(
    validateGraph({ version: 1, nodes: [{ id: 'a', name: 'x', deps: [], acceptanceCriteria: [], maxAttempts: 1 }] })
      .some((e) => e.includes('acceptanceCriteria')),
    'empty acceptance criteria rejected',
  );
  assert.ok(
    validateGraph({ version: 1, nodes: [{ id: 'a', name: 'x', deps: [], acceptanceCriteria: ['c'], maxAttempts: 0 }] })
      .some((e) => e.includes('maxAttempts')),
    'maxAttempts < 1 rejected',
  );
  assert.ok(
    validateGraph({ version: 1, nodes: [{ id: 'a', name: 'x', deps: [], acceptanceCriteria: ['c'], maxAttempts: 1, impl: { executor: 'nope' } }] })
      .some((e) => e.includes('executor')),
    'bad executor grammar rejected',
  );
});

test('validateGraph detects dependency cycles', () => {
  const cyclic: TaskGraph = {
    version: 1,
    nodes: [
      { id: 'a', name: 'A', deps: ['b'], acceptanceCriteria: ['c'], maxAttempts: 1 },
      { id: 'b', name: 'B', deps: ['a'], acceptanceCriteria: ['c'], maxAttempts: 1 },
    ],
  };
  assert.ok(validateGraph(cyclic).some((e) => e.includes('cycle')));
});

test('validateGraph detects self-dependency', () => {
  const selfDep: TaskGraph = {
    version: 1,
    nodes: [{ id: 'a', name: 'A', deps: ['a'], acceptanceCriteria: ['c'], maxAttempts: 1 }],
  };
  assert.ok(validateGraph(selfDep).some((e) => e.includes('itself')));
});

// ---- explode / graphId ------------------------------------------------------

test('createState explodes tasks and gates dependents', () => {
  const s = createState(twoTaskGraph());
  // a has no deps -> impl ready; b depends on a -> impl blocked; both resolves blocked.
  assert.equal(s.subnodes['a.impl']?.status, 'ready');
  assert.equal(s.subnodes['b.impl']?.status, 'blocked');
  assert.equal(s.subnodes['a.resolve']?.status, 'blocked');
  assert.deepEqual(ids(ready(s)), ['a.impl']);
  assert.equal(s.tasks['a']?.status, 'pending');
});

test('computeGraphId is deterministic and salt-sensitive', () => {
  assert.equal(computeGraphId(twoTaskGraph()), computeGraphId(twoTaskGraph()));
  assert.notEqual(computeGraphId(twoTaskGraph(), 'x'), computeGraphId(twoTaskGraph(), 'y'));
});

test('parseSubnodeId round-trips roles', () => {
  assert.deepEqual(parseSubnodeId('a.impl'), { taskId: 'a', role: 'impl' });
  assert.deepEqual(parseSubnodeId('a.resolve'), { taskId: 'a', role: 'resolve' });
  assert.deepEqual(parseSubnodeId('a.audit.3'), { taskId: 'a', role: 'audit', index: 3 });
});

// ---- happy path -------------------------------------------------------------

test('a task flows impl -> resolve -> audit -> done, unblocking dependents', () => {
  const s = createState(twoTaskGraph());

  assert.deepEqual(ids(complete(s, 'a.impl')), ['a.resolve']);
  assert.equal(s.subnodes['a.resolve']?.status, 'ready');
  assert.equal(s.tasks['a']?.status, 'implementing');

  assert.deepEqual(ids(resolve(s, 'a.resolve', panel(2))), ['a.audit.0', 'a.audit.1']);
  assert.equal(s.tasks['a']?.status, 'auditing');

  // Settle waits for the whole round: first auditor passing readies nothing.
  assert.deepEqual(ids(complete(s, 'a.audit.0')), []);
  // Second auditor passing settles the task and unblocks b.
  assert.deepEqual(ids(complete(s, 'a.audit.1')), ['b.impl']);
  assert.equal(s.tasks['a']?.status, 'done');
  assert.equal(s.subnodes['b.impl']?.status, 'ready');
});

// ---- audit failure / reopen -------------------------------------------------

test('a failing audit reopens the implementer with findings and drops the round', () => {
  const s = createState(twoTaskGraph(2));
  complete(s, 'a.impl');
  resolve(s, 'a.resolve', panel(2));

  assert.deepEqual(ids(complete(s, 'a.audit.0')), []);
  // The round settles only when the last auditor reports; this one FAILs.
  assert.deepEqual(ids(fail(s, 'a.audit.1', 'criterion not met')), ['a.impl']);

  const a = s.tasks['a'];
  assert.equal(a?.status, 'implementing');
  assert.equal(a?.attempt, 2, 'attempt incremented');
  assert.deepEqual(a?.findings, ['[f1] criterion not met'], 'failed auditor findings carried forward');

  // The whole audit round is gone; impl is ready again; resolve is blocked.
  assert.equal(s.subnodes['a.audit.0'], undefined);
  assert.equal(s.subnodes['a.audit.1'], undefined);
  assert.equal(s.subnodes['a.impl']?.status, 'ready');
  assert.equal(s.subnodes['a.resolve']?.status, 'blocked');
  // b stays blocked: a is not settled.
  assert.equal(s.subnodes['b.impl']?.status, 'blocked');
});

test('exhausting maxAttempts fails the task but does not halt successors', () => {
  const s = createState(twoTaskGraph(1));
  complete(s, 'a.impl');
  resolve(s, 'a.resolve', panel(1));

  // Single attempt allowed; the fail is terminal for a, yet b still unblocks.
  assert.deepEqual(ids(fail(s, 'a.audit.0', 'still broken')), ['b.impl']);
  assert.equal(s.tasks['a']?.status, 'failed');
  assert.equal(s.subnodes['b.impl']?.status, 'ready', 'failed dependency is non-halting');
});

test('a mixed round with attempts left reopens even if the failure reports first', () => {
  const s = createState(twoTaskGraph(3));
  complete(s, 'a.impl');
  resolve(s, 'a.resolve', panel(2));

  // Failure arrives before the pass; settle still waits for the full round.
  assert.deepEqual(ids(fail(s, 'a.audit.0', 'bad')), []);
  assert.deepEqual(ids(complete(s, 'a.audit.1')), ['a.impl']);
  assert.equal(s.tasks['a']?.attempt, 2);
  assert.deepEqual(s.tasks['a']?.findings, ['[f0] bad']);
});

// ---- guards -----------------------------------------------------------------

test('transitions reject out-of-order or wrong-role calls', () => {
  const s = createState(twoTaskGraph());
  assert.throws(() => complete(s, 'a.resolve'), /use resolve\(\)/);
  assert.throws(() => resolve(s, 'a.resolve', panel(1)), /not ready/); // resolve before impl
  assert.throws(() => resolve(s, 'a.resolve', []), /not ready|non-empty/);
  assert.throws(() => fail(s, 'a.impl', 'x'), /only audit subnodes/);
  assert.throws(() => complete(s, 'ghost.impl'), /no such subnode/);
});

// ---- reporting --------------------------------------------------------------

test('report summarizes per-task status and audits', () => {
  const s = createState(twoTaskGraph());
  complete(s, 'a.impl');
  resolve(s, 'a.resolve', panel(1));
  fail(s, 'a.audit.0', 'nope'); // maxAttempts 2 -> reopens, audits dropped

  const r = report(s);
  const a = r.find((t) => t.id === 'a');
  assert.equal(a?.status, 'implementing');
  assert.equal(a?.attempt, 2);
  assert.equal(r.length, 2);
  assert.equal(allSettled(s), false);
});

// ---- persistence via Engine -------------------------------------------------

test('Engine persists across verb calls and resumes by graphId', () => {
  const engine = new Engine(new MemoryStore());
  const id = engine.init(twoTaskGraph());

  // Re-init the identical graph: same id, state not reset.
  assert.equal(engine.init(twoTaskGraph()), id);

  assert.deepEqual(ids(engine.ready(id)), ['a.impl']);
  engine.complete(id, 'a.impl');
  engine.resolve(id, 'a.resolve', panel(1));
  engine.complete(id, 'a.audit.0');

  // Progress survived because each verb loaded + saved through the store.
  assert.equal(engine.state(id).tasks['a']?.status, 'done');
  assert.deepEqual(ids(engine.ready(id)), ['b.impl']);

  // Re-init still resumes (does not wipe a's completion).
  assert.equal(engine.init(twoTaskGraph()), id);
  assert.equal(engine.state(id).tasks['a']?.status, 'done');
});

test('Engine.init throws on an invalid graph', () => {
  const engine = new Engine(new MemoryStore());
  assert.throws(() => engine.init({ version: 1, nodes: [] } as TaskGraph), /invalid task graph/);
});

test('driving the whole graph to completion settles every task', () => {
  const engine = new Engine(new MemoryStore());
  const id = engine.init(twoTaskGraph());

  for (const taskId of ['a', 'b']) {
    engine.complete(id, `${taskId}.impl`);
    engine.resolve(id, `${taskId}.resolve`, panel(2));
    engine.complete(id, `${taskId}.audit.0`);
    engine.complete(id, `${taskId}.audit.1`);
  }

  assert.equal(engine.done(id), true);
  assert.ok(engine.report(id).every((t) => t.status === 'done'));
});

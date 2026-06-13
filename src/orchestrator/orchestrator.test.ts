import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MockExecutor, OrchestratorError, runWorkflow } from './index.ts';
import type { Task } from '../engine/index.ts';
import type { TaskGraph } from '../engine/index.ts';

function graph(maxAttempts = 2): TaskGraph {
  return {
    version: 1,
    nodes: [
      { id: 'a', name: 'Task A', deps: [], acceptanceCriteria: ['a works'], maxAttempts },
      { id: 'b', name: 'Task B', deps: ['a'], acceptanceCriteria: ['b works'], maxAttempts },
    ],
  };
}

const statusOf = (report: { id: string; status: string }[], id: string) =>
  report.find((t) => t.id === id)?.status;

test('a clean run settles every task and exercises all three roles', async () => {
  const mock = new MockExecutor({ panelSize: () => 2 });
  const { report } = await runWorkflow(graph(), mock);

  assert.equal(statusOf(report, 'a'), 'done');
  assert.equal(statusOf(report, 'b'), 'done');

  for (const id of ['a', 'b']) {
    assert.equal(mock.countCalls('implementer', id), 1);
    assert.equal(mock.countCalls('resolver', id), 1);
    assert.equal(mock.countCalls('auditor', id), 2, 'both panel auditors ran');
  }
});

test('a failing audit reopens the implementer and converges', async () => {
  // Task a fails its audit on attempt 1, passes on attempt 2.
  const mock = new MockExecutor({
    panelSize: () => 2,
    verdict: (taskId, attempt) => (taskId === 'a' && attempt === 1 ? 'FAIL' : 'PASS'),
  });
  const { report } = await runWorkflow(graph(2), mock);

  assert.equal(statusOf(report, 'a'), 'done');
  assert.equal(statusOf(report, 'b'), 'done');
  assert.equal(mock.countCalls('implementer', 'a'), 2, 'implementer re-ran after the failed audit');
  assert.equal(mock.countCalls('resolver', 'a'), 2, 'panel was re-resolved from the new diff');
});

test('the reopened implementer receives the prior round findings', async () => {
  const implementerFindings: string[][] = [];
  const mock = new MockExecutor({
    verdict: (taskId, attempt) => (taskId === 'a' && attempt === 1 ? 'FAIL' : 'PASS'),
    onCall: (req) => {
      if (req.role === 'implementer' && req.taskId === 'a') implementerFindings.push(req.findings);
    },
  });
  await runWorkflow(graph(2), mock);

  assert.deepEqual(implementerFindings[0], [], 'first attempt has no findings');
  assert.equal(implementerFindings[1]?.length, 1, 'second attempt carries the failed audit finding');
  assert.match(implementerFindings[1]?.[0] ?? '', /mock FAIL a/);
});

test('exhausting maxAttempts fails the task but the run still finishes downstream', async () => {
  const mock = new MockExecutor({ verdict: (taskId) => (taskId === 'a' ? 'FAIL' : 'PASS') });
  const { report } = await runWorkflow(graph(2), mock);

  assert.equal(statusOf(report, 'a'), 'failed');
  assert.equal(statusOf(report, 'b'), 'done', 'failed dependency is non-halting');
  assert.equal(mock.countCalls('implementer', 'a'), 2, 'tried exactly maxAttempts times');
});

test('a BLOCKED implementer halts the run with an OrchestratorError', async () => {
  const mock = new MockExecutor({ blocked: (taskId) => taskId === 'a' });
  let notified = '';
  await assert.rejects(
    runWorkflow(graph(), mock, { onBlocked: (req) => (notified = req.taskId) }),
    OrchestratorError,
  );
  assert.equal(notified, 'a', 'onBlocked fired before halting');
});

test('a human gate pauses dependents until it is cleared', async () => {
  const timeline: string[] = [];
  const gatedGraph: TaskGraph = {
    version: 1,
    nodes: [
      { id: 'a', name: 'A', deps: [], acceptanceCriteria: ['ok'], maxAttempts: 1, humanGate: true },
      { id: 'b', name: 'B', deps: ['a'], acceptanceCriteria: ['ok'], maxAttempts: 1 },
    ],
  };
  const mock = new MockExecutor({
    onCall: (req) => timeline.push(`${req.role}:${req.taskId}`),
  });
  const gatedTasks: string[] = [];

  await runWorkflow(gatedGraph, mock, {
    onHumanGate: (task: Task) => {
      gatedTasks.push(task.id);
      timeline.push(`gate:${task.id}`);
    },
  });

  assert.deepEqual(gatedTasks, ['a'], 'gate fired once for task a');
  const gateIdx = timeline.indexOf('gate:a');
  const bImplIdx = timeline.indexOf('implementer:b');
  assert.ok(gateIdx >= 0 && bImplIdx >= 0 && gateIdx < bImplIdx, 'b started only after the gate cleared');
});

test('independent roots run and both complete', async () => {
  const fan: TaskGraph = {
    version: 1,
    nodes: [
      { id: 'x', name: 'X', deps: [], acceptanceCriteria: ['ok'], maxAttempts: 1 },
      { id: 'y', name: 'Y', deps: [], acceptanceCriteria: ['ok'], maxAttempts: 1 },
      { id: 'z', name: 'Z', deps: ['x', 'y'], acceptanceCriteria: ['ok'], maxAttempts: 1 },
    ],
  };
  const mock = new MockExecutor();
  const { report } = await runWorkflow(fan, mock);
  assert.ok(report.every((t) => t.status === 'done'));
  // z's implementer must have started after both x and y settled.
  assert.equal(mock.countCalls('implementer', 'z'), 1);
});

#!/usr/bin/env node
/**
 * odw — drive a task graph through the plan → execute → audit harness.
 *
 *   odw validate <graph.json>                 check a task graph
 *   odw run <graph.json> [options]            run it (real model by default)
 *   odw demo                                  run a built-in example with the mock
 *
 * run options:
 *   --mock                 use the deterministic mock runner (no API, no install)
 *   --cwd <dir>            working directory for the bash tool (real runs)
 *   --state-dir <dir>      persist run state under <dir> (resumable)
 *   --concurrency <n>      max concurrent agents (default 8)
 *
 * A real run needs `npm install @anthropic-ai/sdk` and ANTHROPIC_API_KEY.
 */

import { readFileSync } from 'node:fs';

import { FileStore, validateGraph } from './engine/index.ts';
import type { TaskGraph, TaskReport } from './engine/index.ts';
import { MockExecutor, runWorkflow } from './orchestrator/index.ts';
import type { AgentRunner, OrchestratorEvent, RunOptions } from './orchestrator/index.ts';

function die(message: string): never {
  console.error(message);
  process.exit(1);
}

function readGraph(path: string): TaskGraph {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as TaskGraph;
  } catch (err) {
    return die(`could not read graph ${path}: ${(err as Error).message}`);
  }
}

function parseFlags(args: string[]): { flags: Record<string, string | boolean>; positionals: string[] } {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (!a.startsWith('--')) {
      positionals.push(a);
      continue;
    }
    const body = a.slice(2);
    const eq = body.indexOf('=');
    if (eq >= 0) {
      flags[body.slice(0, eq)] = body.slice(eq + 1);
    } else {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[body] = next;
        i++;
      } else {
        flags[body] = true;
      }
    }
  }
  return { flags, positionals };
}

function logEvent(e: OrchestratorEvent): void {
  if (e.type === 'dispatch') {
    console.log(`  → ${e.role.padEnd(11)} ${e.subnodeId}  (attempt ${e.attempt})`);
  } else if (e.type === 'result') {
    const r = e.res;
    const detail =
      r.kind === 'implementer' ? r.status
      : r.kind === 'resolver' ? `panel of ${r.panel.length}`
      : r.verdict;
    console.log(`  ✓ ${e.role.padEnd(11)} ${e.subnodeId}  ${detail}`);
  } else if (e.type === 'gate') {
    console.log(`  ⏸ human gate: ${e.taskId}`);
  } else if (e.type === 'done') {
    console.log(`  ▣ run settled (${e.graphId})`);
  }
}

function printReport(report: TaskReport[]): void {
  const mark: Record<string, string> = { done: '✓', failed: '✗', pending: '·', implementing: '⋯', auditing: '⋯' };
  const width = Math.max(4, ...report.map((t) => t.id.length));
  console.log('\nResult');
  console.log(`  ${'TASK'.padEnd(width)}  STATUS      ATTEMPTS  AUDITS`);
  for (const t of report) {
    const audits = t.audits.map((a) => `${a.focus}:${a.status}`).join(', ') || '—';
    const status = `${mark[t.status] ?? '?'} ${t.status}`;
    console.log(`  ${t.id.padEnd(width)}  ${status.padEnd(10)}  ${t.attempt}/${t.maxAttempts}       ${audits}`);
  }
  const failed = report.filter((t) => t.status === 'failed');
  if (failed.length > 0) console.log(`\n  ${failed.length} task(s) FAILED: ${failed.map((t) => t.id).join(', ')}`);
}

const DEMO_GRAPH: TaskGraph = {
  version: 1,
  nodes: [
    { id: 'scaffold', name: 'Scaffold the module', deps: [], acceptanceCriteria: ['module file exists', 'exports are declared'], maxAttempts: 2 },
    { id: 'logic', name: 'Implement the core logic', deps: ['scaffold'], acceptanceCriteria: ['function returns correct values', 'edge cases handled'], maxAttempts: 3 },
    { id: 'tests', name: 'Add tests', deps: ['scaffold'], acceptanceCriteria: ['tests cover the logic', 'suite passes'], maxAttempts: 2 },
    { id: 'integrate', name: 'Wire it together', deps: ['logic', 'tests'], acceptanceCriteria: ['end-to-end check passes'], maxAttempts: 2, humanGate: true },
  ],
};

async function runGraph(graph: TaskGraph, flags: Record<string, string | boolean>): Promise<void> {
  const errors = validateGraph(graph);
  if (errors.length > 0) die(`invalid task graph:\n  - ${errors.join('\n  - ')}`);

  let runner: AgentRunner;
  if (flags['mock']) {
    runner = new MockExecutor();
    console.log('Running with the mock runner (no model calls).\n');
  } else {
    const mod = await import('./executors/anthropic.ts').catch(() =>
      die('real runs need @anthropic-ai/sdk — `npm install @anthropic-ai/sdk` (or pass --mock)'),
    );
    runner = new mod.AnthropicExecutor({ cwd: String(flags['cwd'] ?? process.cwd()) });
    console.log('Running with the Claude API (claude-opus-4-8).\n');
  }

  const opts: RunOptions = { onEvent: logEvent };
  if (typeof flags['state-dir'] === 'string') opts.store = new FileStore(flags['state-dir']);
  if (typeof flags['concurrency'] === 'string') opts.concurrency = Number(flags['concurrency']);
  opts.onHumanGate = (task) => {
    console.log(`  ⏸ task "${task.id}" passed its audits and wants human verification — auto-approving in CLI.`);
  };

  const { report } = await runWorkflow(graph, runner, opts);
  printReport(report);
}

function help(): void {
  console.log(
    [
      'odw — plan → execute → audit harness',
      '',
      'Usage:',
      '  odw validate <graph.json>',
      '  odw run <graph.json> [--mock] [--cwd <dir>] [--state-dir <dir>] [--concurrency <n>]',
      '  odw demo',
      '',
      'A real run needs `npm install @anthropic-ai/sdk` and ANTHROPIC_API_KEY; --mock and demo need neither.',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const { flags, positionals } = parseFlags(rest);

  switch (cmd) {
    case 'validate': {
      const path = positionals[0] ?? die('usage: odw validate <graph.json>');
      const errors = validateGraph(readGraph(path));
      if (errors.length === 0) {
        console.log('valid task graph');
      } else {
        die(`invalid:\n  - ${errors.join('\n  - ')}`);
      }
      break;
    }
    case 'run': {
      const path = positionals[0] ?? die('usage: odw run <graph.json> [options]');
      await runGraph(readGraph(path), flags);
      break;
    }
    case 'demo': {
      await runGraph(DEMO_GRAPH, { ...flags, mock: true });
      break;
    }
    default:
      help();
      if (cmd !== undefined && cmd !== 'help' && cmd !== '--help') process.exit(1);
  }
}

main().catch((err) => die(String(err?.stack ?? err)));

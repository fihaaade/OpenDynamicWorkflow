#!/usr/bin/env node
/**
 * odw-engine — the deterministic engine exposed as a verb-level CLI.
 *
 * This is the shared backbone both the Claude Code plugin and the Codex plugin
 * drive: the HOST agent (Claude Code's main loop, or Codex) is the orchestrator,
 * and it calls these verbs over the shell to advance a persisted task graph.
 * The engine holds the truth; the host spawns the subagents.
 *
 *   odw-engine validate --graph <file>
 *   odw-engine init     --graph <file> [--salt <s>]      -> prints GRAPH_ID
 *   odw-engine ready    --id <gid>                        -> ready subnodes
 *   odw-engine complete --id <gid> --node <subnode>       -> newly-ready subnodes
 *   odw-engine resolve  --id <gid> --node <T.resolve> --panel <json|@file>
 *   odw-engine fail     --id <gid> --node <T.audit.i> [--reason <text>]
 *   odw-engine show     --id <gid> --node <subnode>       -> one subnode as JSON
 *   odw-engine report   --id <gid> [--json]               -> task table
 *   odw-engine status   --id <gid> [--json]               -> subnode table
 *   odw-engine done     --id <gid>                        -> "true" | "false"
 *
 * Each ready/complete/resolve/fail line is tab-separated: `<id>\t<role>\t<executor>`.
 * Roles: impl → implementer, resolve → audit-resolver, audit → auditor.
 * Add --json to any of those for a machine-parseable array instead.
 *
 * State persists under --state-dir, else $ODW_STATE_DIR, else ./.odw/state.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Engine, FileStore, validateGraph } from './engine/index.ts';
import type { Panel, Subnode, TaskGraph } from './engine/index.ts';

function die(message: string): never {
  console.error(message);
  process.exit(1);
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

function need(flags: Record<string, string | boolean>, key: string): string {
  const v = flags[key];
  if (typeof v !== 'string' || v === '') die(`missing required --${key}`);
  return v;
}

function stateDir(flags: Record<string, string | boolean>): string {
  if (typeof flags['state-dir'] === 'string') return flags['state-dir'];
  return process.env['ODW_STATE_DIR'] ?? join(process.cwd(), '.odw', 'state');
}

function engineFor(flags: Record<string, string | boolean>): Engine {
  return new Engine(new FileStore(stateDir(flags)));
}

function readGraph(path: string): TaskGraph {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as TaskGraph;
  } catch (err) {
    return die(`could not read graph ${path}: ${(err as Error).message}`);
  }
}

/** Accept a panel inline or as `@path`; normalize `audit_prompt` → `auditPrompt`. */
function readPanel(value: string): Panel {
  const text = value.startsWith('@') ? readFileSync(value.slice(1), 'utf8') : value;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return die(`--panel is not valid JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(raw)) die('--panel must be a JSON array');
  return raw.map((entry) => {
    const e = entry as Record<string, unknown>;
    const focus = typeof e['focus'] === 'string' ? e['focus'] : '';
    const executor = typeof e['executor'] === 'string' ? e['executor'] : '';
    const auditPrompt =
      typeof e['auditPrompt'] === 'string' ? e['auditPrompt']
      : typeof e['audit_prompt'] === 'string' ? e['audit_prompt']
      : '';
    return { focus, executor, auditPrompt };
  });
}

function emitSubnodes(list: Subnode[], json: boolean): void {
  if (json) {
    console.log(JSON.stringify(list.map((s) => ({ id: s.id, role: s.role, executor: s.executor, focus: s.focus, auditPrompt: s.auditPrompt }))));
    return;
  }
  for (const s of list) console.log([s.id, s.role, s.executor].join('\t'));
}

function main(): void {
  const [cmd, ...rest] = process.argv.slice(2);
  const { flags } = parseFlags(rest);
  const json = flags['json'] === true;

  switch (cmd) {
    case 'validate': {
      const graph = readGraph(need(flags, 'graph'));
      const errors = validateGraph(graph);
      if (errors.length === 0) console.log(`ok\t${(graph as TaskGraph).nodes?.length ?? 0} tasks`);
      else die(`invalid:\n  - ${errors.join('\n  - ')}`);
      break;
    }
    case 'init': {
      const graph = readGraph(need(flags, 'graph'));
      const salt = typeof flags['salt'] === 'string' ? flags['salt'] : '';
      console.log(engineFor(flags).init(graph, salt));
      break;
    }
    case 'ready':
      emitSubnodes(engineFor(flags).ready(need(flags, 'id')), json);
      break;
    case 'complete':
      emitSubnodes(engineFor(flags).complete(need(flags, 'id'), need(flags, 'node')), json);
      break;
    case 'resolve':
      emitSubnodes(engineFor(flags).resolve(need(flags, 'id'), need(flags, 'node'), readPanel(need(flags, 'panel'))), json);
      break;
    case 'fail':
      emitSubnodes(
        engineFor(flags).fail(need(flags, 'id'), need(flags, 'node'), typeof flags['reason'] === 'string' ? flags['reason'] : ''),
        json,
      );
      break;
    case 'show': {
      const node = engineFor(flags).status(need(flags, 'id')).find((s) => s.id === need(flags, 'node'));
      if (!node) die(`no such subnode: ${need(flags, 'node')}`);
      console.log(JSON.stringify(node));
      break;
    }
    case 'report': {
      const report = engineFor(flags).report(need(flags, 'id'));
      if (json) {
        console.log(JSON.stringify(report));
      } else {
        for (const t of report) {
          const audits = t.audits.map((a) => `${a.focus}:${a.status}`).join(',') || '-';
          console.log([t.id, t.status, `${t.attempt}/${t.maxAttempts}`, audits].join('\t'));
        }
      }
      break;
    }
    case 'status': {
      const list = engineFor(flags).status(need(flags, 'id'));
      if (json) console.log(JSON.stringify(list));
      else for (const s of list) console.log([s.id, s.role, s.status, s.executor].join('\t'));
      break;
    }
    case 'done':
      console.log(engineFor(flags).done(need(flags, 'id')) ? 'true' : 'false');
      break;
    default:
      die('usage: odw-engine <validate|init|ready|complete|resolve|fail|show|report|status|done> [--id <gid>] [--graph <file>] [--node <id>] [--panel <json|@file>] [--state-dir <dir>] [--json]');
  }
}

main();

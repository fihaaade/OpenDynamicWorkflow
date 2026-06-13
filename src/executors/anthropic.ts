/**
 * AnthropicExecutor — a real {@link AgentRunner} backed by the Claude API.
 *
 * This is the only module that depends on `@anthropic-ai/sdk`. The engine,
 * orchestrator, and mock runner have zero dependencies and run under plain
 * `node --test`; install the SDK and set ANTHROPIC_API_KEY only when you want to
 * drive a workflow with a real model:
 *
 *   npm install @anthropic-ai/sdk
 *   export ANTHROPIC_API_KEY=sk-ant-...
 *
 * Each role runs a manual agentic loop with the Anthropic bash tool, so the
 * implementer genuinely edits the working tree and the auditor genuinely
 * inspects it. Output is parsed by the contracts in `../agents/prompts.ts`.
 *
 * Defaults follow Anthropic's current guidance: model `claude-opus-4-8`,
 * adaptive thinking, max_tokens 16000 (non-streaming, under the SDK timeout).
 */

import { execSync } from 'node:child_process';
import Anthropic from '@anthropic-ai/sdk';

import type { AgentRequest, AgentResult, AgentRunner } from '../orchestrator/types.ts';
import {
  auditorSystem,
  implementerSystem,
  implementerUser,
  parseAuditorVerdict,
  parseImplementerResult,
  parsePanel,
  resolverSystem,
  resolverUser,
} from '../agents/prompts.ts';

export interface AnthropicExecutorConfig {
  /** Working directory the bash tool runs in. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Model id. Defaults to `claude-opus-4-8`. */
  model?: string;
  /** Per-response output cap. Defaults to 16000. */
  maxTokens?: number;
  /** Safety cap on bash tool round-trips per agent. Defaults to 50. */
  maxToolTurns?: number;
  /** Inject a preconstructed client (e.g. a custom base URL). */
  client?: Anthropic;
  /** Override bash execution (e.g. to sandbox it). */
  runBash?: (command: string, cwd: string) => string;
}

const BASH_TOOL = { type: 'bash_20250124', name: 'bash' } as const;

export class AnthropicExecutor implements AgentRunner {
  private readonly client: Anthropic;
  private readonly cwd: string;
  private readonly model: string;
  private readonly maxTokens: number;
  private readonly maxToolTurns: number;
  private readonly runBash: (command: string, cwd: string) => string;

  constructor(cfg: AnthropicExecutorConfig = {}) {
    this.client = cfg.client ?? new Anthropic();
    this.cwd = cfg.cwd ?? process.cwd();
    this.model = cfg.model ?? 'claude-opus-4-8';
    this.maxTokens = cfg.maxTokens ?? 16000;
    this.maxToolTurns = cfg.maxToolTurns ?? 50;
    this.runBash = cfg.runBash ?? defaultRunBash;
  }

  async run(req: AgentRequest): Promise<AgentResult> {
    const { system, user } = this.prompt(req);
    const text = await this.agentLoop(system, user);
    if (req.role === 'implementer') return parseImplementerResult(text);
    if (req.role === 'resolver') return { kind: 'resolver', panel: parsePanel(text) };
    return parseAuditorVerdict(text);
  }

  private prompt(req: AgentRequest): { system: string; user: string } {
    if (req.role === 'implementer') return { system: implementerSystem(), user: implementerUser(req) };
    if (req.role === 'resolver') return { system: resolverSystem(), user: resolverUser(req) };
    // auditor: the resolver already authored the complete blind-audit body.
    return { system: auditorSystem(), user: req.auditPrompt ?? '' };
  }

  /** Manual tool-use loop: create → run bash on each tool_use → repeat to end_turn. */
  private async agentLoop(system: string, user: string): Promise<string> {
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content: user }];

    for (let turn = 0; turn < this.maxToolTurns; turn++) {
      const response = await this.client.messages.create({
        model: this.model,
        max_tokens: this.maxTokens,
        system,
        thinking: { type: 'adaptive' },
        tools: [BASH_TOOL],
        messages,
      });

      // Preserve full content (including thinking blocks) on the assistant turn.
      messages.push({ role: 'assistant', content: response.content });

      if (response.stop_reason !== 'tool_use') {
        return textOf(response.content);
      }

      const toolResults: Anthropic.ToolResultBlockParam[] = [];
      for (const block of response.content) {
        if (block.type !== 'tool_use') continue;
        const input = block.input as { command?: string; restart?: boolean };
        const output = input.restart
          ? 'bash session restarted'
          : this.runBash(input.command ?? '', this.cwd);
        toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: output });
      }
      messages.push({ role: 'user', content: toolResults });
    }

    // Ran out of tool turns without a final answer — fail safe, don't fabricate one.
    return 'STATUS: BLOCKED\nBLOCKED_REASON: exceeded tool-turn budget\nVERDICT: FAIL\nFINDINGS: exceeded tool-turn budget';
  }
}

/** Concatenate the text blocks of a response. */
function textOf(content: Anthropic.ContentBlock[]): string {
  return content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

/** Run a bash command in `cwd`, returning combined output (including failures). */
function defaultRunBash(command: string, cwd: string): string {
  try {
    return execSync(command, {
      cwd,
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return `command failed:\n${e.stdout ?? ''}${e.stderr ?? ''}${e.message ?? ''}`.slice(0, 100_000);
  }
}

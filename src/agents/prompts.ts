/**
 * Agent prompts and output parsers.
 *
 * Three roles, three contracts the orchestrator keys on:
 *   - implementer → `STATUS: COMPLETE | BLOCKED`
 *   - resolver    → `PANEL:` + a JSON array of blind auditors
 *   - auditor     → `VERDICT: PASS | FAIL`
 *
 * The prompts encode the blind-audit method (an auditor verifies the diff
 * against the acceptance criteria, never the implementer's reasoning) and the
 * MECE-panel idea from the article's audit-resolver. The parsers are pure and
 * fail safe: an implementer with no clear STATUS is treated as BLOCKED, and an
 * auditor with no clear VERDICT is treated as FAIL — ambiguity never silently
 * passes a task.
 */

import { DEFAULT_EXECUTOR } from '../engine/index.ts';
import type { Panel } from '../engine/index.ts';
import type { AgentRequest, AgentResult } from '../orchestrator/types.ts';

// ---- implementer ------------------------------------------------------------

export function implementerSystem(): string {
  return [
    'You are an IMPLEMENTER in a plan→execute→audit harness. You do one task of a larger plan.',
    'Work directly in the repository with the bash tool. Make the change, then verify it yourself',
    'against every acceptance criterion before reporting done — investigate, do not assume.',
    'Do only what the task asks: no unrequested refactors, abstractions, or scope creep.',
    '',
    'End your final message with this block, exactly:',
    '',
    'STATUS: COMPLETE',
    'SUMMARY: <one line on what you changed>',
    'CHANGED_FILES: <comma-separated paths you touched>',
    '',
    'If a genuine blocker stops you (missing dependency, contradictory instruction), end with:',
    '',
    'STATUS: BLOCKED',
    'BLOCKED_REASON: <what blocked you>',
  ].join('\n');
}

export function implementerUser(req: AgentRequest): string {
  const lines = [
    `TASK: ${req.task.id} — ${req.task.name}`,
    `ATTEMPT: ${req.attempt} of ${req.task.maxAttempts}`,
    '',
    'ACCEPTANCE CRITERIA:',
    ...req.task.acceptanceCriteria.map((c) => `  - ${c}`),
  ];
  if (req.findings.length > 0) {
    lines.push(
      '',
      'A PREVIOUS ATTEMPT FAILED AUDIT. Fix exactly these findings:',
      ...req.findings.map((f) => `  - ${f}`),
    );
  }
  return lines.join('\n');
}

export function parseImplementerResult(text: string): AgentResult {
  const status = /STATUS:\s*(COMPLETE|BLOCKED)/i.exec(text)?.[1]?.toUpperCase();
  if (status === 'COMPLETE') {
    const summary = firstLineAfter(text, 'SUMMARY:');
    const changed = firstLineAfter(text, 'CHANGED_FILES:');
    const changedFiles = changed
      ? changed.split(/[,\n]/).map((s) => s.trim()).filter(Boolean)
      : [];
    return { kind: 'implementer', status: 'COMPLETE', summary, changedFiles };
  }
  // Missing or BLOCKED status → treat as blocked; never auto-complete on ambiguity.
  const reason = firstLineAfter(text, 'BLOCKED_REASON:') || 'implementer did not report STATUS: COMPLETE';
  return { kind: 'implementer', status: 'BLOCKED', blockedReason: reason };
}

// ---- resolver (audit panel designer) ----------------------------------------

export function resolverSystem(): string {
  return [
    'You are an AUDIT RESOLVER. For one completed task, design a panel of blind auditors that is',
    'MECE over how this change can fail: collectively exhaustive across its real risk surface, each',
    'auditor focused on one mutually-exclusive concern. Always include a "Technical Execution"',
    'auditor (run the tests/build, prove the mechanically-checkable criteria) as the baseline. Add',
    'others only when the change can fail in that way (e.g. Semantic/Architectural, Performance,',
    'Behavioral, Security). You design the audits; you do not perform them.',
    '',
    'Each auditor prompt MUST be a complete, ready-to-run blind audit: it states the auditor is',
    'blind to the implementer\'s reasoning, lists the acceptance criteria, gives a concrete',
    'verification method, and demands a final `VERDICT: PASS | FAIL` with FINDINGS on failure.',
    '',
    'End your message with exactly:',
    '',
    'PANEL:',
    '[',
    '  { "focus": "Technical Execution", "executor": "subagent(general-purpose)", "audit_prompt": "<full blind-audit prompt>" }',
    ']',
    '',
    'The PANEL value MUST be valid JSON: a non-empty array of {focus, executor, audit_prompt}.',
  ].join('\n');
}

export function resolverUser(req: AgentRequest): string {
  return [
    `TASK: ${req.task.id} — ${req.task.name}`,
    '',
    'ACCEPTANCE CRITERIA:',
    ...req.task.acceptanceCriteria.map((c) => `  - ${c}`),
    '',
    'Inspect the actual change (e.g. `git diff`, read the touched files) before composing the panel.',
  ].join('\n');
}

export function parsePanel(text: string): Panel {
  const json = extractJsonArray(text, 'PANEL:');
  if (!json) throw new Error('resolver did not emit a parseable PANEL JSON array');
  const raw = JSON.parse(json) as unknown;
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('PANEL must be a non-empty array');
  return raw.map((entry, i) => {
    const e = entry as Record<string, unknown>;
    const focus = typeof e['focus'] === 'string' && e['focus'] ? e['focus'] : `audit-${i}`;
    const executor = typeof e['executor'] === 'string' && e['executor'] ? e['executor'] : DEFAULT_EXECUTOR;
    const auditPrompt = typeof e['audit_prompt'] === 'string' ? e['audit_prompt'] : '';
    if (!auditPrompt) throw new Error(`PANEL[${i}] is missing audit_prompt`);
    return { focus, executor, auditPrompt };
  });
}

// ---- auditor ----------------------------------------------------------------

export function auditorSystem(): string {
  return [
    'You are a BLIND AUDITOR. You did not implement this task and you must verify against evidence,',
    'not against any claim. Inspect the actual artifacts with the bash tool (read files, run the',
    'stated checks); do not modify anything. Check each acceptance criterion individually and argue',
    'with the result — confirm the goal is truly met, not merely that files exist.',
    '',
    'End your final message with exactly:',
    '',
    'VERDICT: PASS',
    '',
    'or, if any criterion is unmet:',
    '',
    'VERDICT: FAIL',
    'FINDINGS: <concrete defects + specific fix directives for the next implementer attempt>',
  ].join('\n');
}

export function parseAuditorVerdict(text: string): AgentResult {
  const verdict = /VERDICT:\s*(PASS|FAIL)/i.exec(text)?.[1]?.toUpperCase();
  if (verdict === 'PASS') return { kind: 'auditor', verdict: 'PASS' };
  // Missing or FAIL verdict → fail safe; ambiguity must not pass.
  const findings =
    textAfter(text, 'FINDINGS:') ||
    (verdict === 'FAIL' ? 'auditor reported FAIL without findings' : 'auditor did not emit a VERDICT: PASS|FAIL');
  return { kind: 'auditor', verdict: 'FAIL', findings };
}

// ---- parsing helpers --------------------------------------------------------

/** The trimmed remainder of the line that starts with `label`. */
function firstLineAfter(text: string, label: string): string {
  for (const line of text.split('\n')) {
    const idx = line.indexOf(label);
    if (idx >= 0) return line.slice(idx + label.length).trim();
  }
  return '';
}

/** Everything after the first occurrence of `label`, trimmed. */
function textAfter(text: string, label: string): string {
  const idx = text.indexOf(label);
  return idx < 0 ? '' : text.slice(idx + label.length).trim();
}

/**
 * Extract the first balanced `[...]` JSON array that appears at or after `marker`.
 * Tolerates prose and code fences around it.
 */
function extractJsonArray(text: string, marker: string): string | null {
  const from = text.indexOf(marker);
  const search = from < 0 ? text : text.slice(from + marker.length);
  const start = search.indexOf('[');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < search.length; i++) {
    const ch = search[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) return search.slice(start, i + 1);
    }
  }
  return null;
}

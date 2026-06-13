import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  parseAuditorVerdict,
  parseImplementerResult,
  parsePanel,
} from './prompts.ts';

test('parseImplementerResult reads COMPLETE with summary and files', () => {
  const r = parseImplementerResult(
    'did the work\n\nSTATUS: COMPLETE\nSUMMARY: added the parser\nCHANGED_FILES: a.ts, b.ts',
  );
  assert.equal(r.kind, 'implementer');
  assert.equal(r.kind === 'implementer' && r.status, 'COMPLETE');
  if (r.kind === 'implementer' && r.status === 'COMPLETE') {
    assert.equal(r.summary, 'added the parser');
    assert.deepEqual(r.changedFiles, ['a.ts', 'b.ts']);
  }
});

test('parseImplementerResult reads BLOCKED with reason', () => {
  const r = parseImplementerResult('STATUS: BLOCKED\nBLOCKED_REASON: missing config file');
  assert.ok(r.kind === 'implementer' && r.status === 'BLOCKED');
  if (r.kind === 'implementer' && r.status === 'BLOCKED') {
    assert.equal(r.blockedReason, 'missing config file');
  }
});

test('parseImplementerResult treats a missing STATUS as BLOCKED (never auto-complete)', () => {
  const r = parseImplementerResult('I think I am basically done, looks good!');
  assert.ok(r.kind === 'implementer' && r.status === 'BLOCKED');
});

test('parsePanel extracts a JSON array after the PANEL marker', () => {
  const panel = parsePanel(
    'Here is the panel.\n\nPANEL:\n[\n' +
      '  {"focus":"Technical Execution","executor":"subagent(general-purpose)","audit_prompt":"run the tests"},\n' +
      '  {"focus":"Behavioral","executor":"subagent(general-purpose)","audit_prompt":"drive the UI"}\n' +
      ']\n',
  );
  assert.equal(panel.length, 2);
  assert.equal(panel[0]?.focus, 'Technical Execution');
  assert.equal(panel[1]?.auditPrompt, 'drive the UI');
});

test('parsePanel tolerates brackets inside audit_prompt strings', () => {
  const panel = parsePanel(
    'PANEL: [{"focus":"f","executor":"subagent(general-purpose)","audit_prompt":"check array[0] and list[1]"}]',
  );
  assert.equal(panel.length, 1);
  assert.match(panel[0]?.auditPrompt ?? '', /array\[0\]/);
});

test('parsePanel defaults a missing executor and rejects a missing prompt', () => {
  const panel = parsePanel('PANEL: [{"focus":"f","audit_prompt":"do it"}]');
  assert.equal(panel[0]?.executor, 'subagent(general-purpose)');
  assert.throws(() => parsePanel('PANEL: [{"focus":"f","executor":"subagent(general-purpose)"}]'), /audit_prompt/);
});

test('parsePanel throws when no array is present', () => {
  assert.throws(() => parsePanel('no panel here'), /parseable PANEL/);
});

test('parseAuditorVerdict reads PASS', () => {
  const r = parseAuditorVerdict('all criteria met\nVERDICT: PASS');
  assert.ok(r.kind === 'auditor' && r.verdict === 'PASS');
});

test('parseAuditorVerdict reads FAIL with findings', () => {
  const r = parseAuditorVerdict('VERDICT: FAIL\nFINDINGS: criterion 2 not satisfied; add the guard');
  assert.ok(r.kind === 'auditor' && r.verdict === 'FAIL');
  if (r.kind === 'auditor' && r.verdict === 'FAIL') {
    assert.match(r.findings, /criterion 2/);
  }
});

test('parseAuditorVerdict treats a missing VERDICT as FAIL (never auto-pass)', () => {
  const r = parseAuditorVerdict('looks fine to me');
  assert.ok(r.kind === 'auditor' && r.verdict === 'FAIL');
});

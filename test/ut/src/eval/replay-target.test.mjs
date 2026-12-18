import test from 'node:test';
import assert from 'node:assert/strict';
import { Redactor } from '../../../../dist/agent/common.js';
import { buildReplaySnapshot } from '../../../../dist/eval/replay/snapshot.js';
import { buildReplayReviewPrompt } from '../../../../dist/eval/replay/prompt.js';
import { redactReplayText } from '../../../../dist/eval/replay/redact.js';
import {
  replayObserved,
  replayTaskKind,
  scoreReplayTask,
  validateReplayOutput,
} from '../../../../dist/eval/replay/targets.js';

const HEAD = 'b'.repeat(40);

test('ai_review output contract validates verdict and findings, dropping unknown fields', () => {
  const raw = JSON.stringify({
    verdict: 'must_fix',
    extra: 'ignored',
    findings: [{
      title: 'Null dereference', severity: 'high', body: 'The handler can receive a missing user.',
      format: 'inline', path: 'src/handler.ts', line: 12, actionable: true, within_goal: true,
      requires_human_decision: false, ignored_field: 'drop me',
    }],
  });
  const valid = validateReplayOutput(raw);
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.value, {
    verdict: 'must_fix',
    findings: [{
      title: 'Null dereference', severity: 'high', body: 'The handler can receive a missing user.',
      format: 'inline', path: 'src/handler.ts', line: 12, actionable: true, within_goal: true,
      requires_human_decision: false,
    }],
  });
  assert.equal('extra' in valid.value, false);
  assert.equal('ignored_field' in valid.value.findings[0], false);

  assert.deepEqual(validateReplayOutput('not json'), { ok: false, error: 'replay_output_invalid_json' });
  assert.deepEqual(validateReplayOutput('{"verdict":"maybe","findings":[]}'), { ok: false, error: 'replay_output_invalid_verdict' });
  assert.deepEqual(validateReplayOutput('{"verdict":"clean","findings":{}}'), { ok: false, error: 'replay_output_invalid_findings' });
  assert.deepEqual(validateReplayOutput('{"verdict":"clean","findings":[{"body":""}]}'), { ok: false, error: 'replay_output_invalid_finding' });
  assert.deepEqual(validateReplayOutput('{"verdict":"clean","findings":[{"body":"x","format":"inline","path":"a.ts"}]}'), { ok: false, error: 'replay_output_invalid_finding' });
  assert.deepEqual(validateReplayOutput('{"verdict":"clean","findings":[{"body":"x","severity":"critical"}]}'), { ok: false, error: 'replay_output_invalid_finding' });
});

test('ai_review scoring uses deterministic json_path_equals checks without exposing expected in observed', () => {
  const mustFix = { checks: [{ id: 'fault', kind: 'json_path_equals', value: { path: '$.verdict', equals: 'must_fix' }, weight: 1, critical: true }] };
  const clean = { checks: [{ id: 'safe', kind: 'json_path_equals', value: { path: '$.verdict', equals: 'clean' }, weight: 1, critical: true }] };
  const rawFix = '{"verdict":"must_fix","findings":[]}';
  const rawClean = '{"verdict":"clean","findings":[]}';
  const fix = validateReplayOutput(rawFix);
  const cleanOut = validateReplayOutput(rawClean);
  assert.ok(fix.ok && cleanOut.ok);
  const passed = scoreReplayTask(mustFix, rawFix, fix.value);
  assert.equal(passed.score.passed, true);
  assert.equal(passed.score.score, 1);
  assert.equal(passed.score.layers[0].pass, true);
  assert.deepEqual(passed.observed, { output: rawFix, verdict: 'must_fix', findings: [] });
  assert.equal('expected' in passed.observed, false);

  const failed = scoreReplayTask(clean, rawFix, fix.value);
  assert.equal(failed.score.passed, false);
  assert.equal(failed.score.score, 0);
  assert.equal(failed.score.layers[0].pass, false);
  assert.equal(scoreReplayTask(mustFix, rawFix, cleanOut.value).score.passed, false);
  assert.equal(replayTaskKind('outcome_escape'), 'fault');
  assert.equal(replayTaskKind('outcome'), 'safe');
  assert.equal(replayTaskKind('manual'), null);
  assert.deepEqual(replayObserved(rawFix, fix.value), { output: rawFix, verdict: 'must_fix', findings: [] });
});

test('review prompt carries redacted diff and metadata but never expected labels or attribution evidence', () => {
  const redactor = new Redactor();
  const secret = 'SECRET_TOKEN_VALUE_12345';
  redactor.add(secret);
  const snapshot = buildReplaySnapshot([
    { filename: 'src/handler.ts', status: 'modified', additions: 1, deletions: 1, patch: `-const old = 1;\n+const token = "${secret}";` },
  ], { redact: value => redactReplayText(value, redactor) });
  const task = {
    title: 'PR title with ' + secret,
    context: {
      kind: 'pr_outcome_eval',
      repository_full_name: 'acme/core',
      pr_number: 42,
      title: 'Fix handler ' + secret,
      base_ref: 'main',
      head_ref: 'feat/handler',
      head_sha: HEAD,
      changed_files: 1,
      additions: 1,
      deletions: 1,
      merged_at: '2026-12-01T00:00:00Z',
      ground_truth: 'fault',
      outcome_kinds: ['revert'],
      attributions: [{ evidence_ref: 'PRIVATE_ATTRIBUTION_EVIDENCE' }],
      expected: { ground_truth: 'fault', secret_marker: 'PRIVATE_EXPECTED_MARKER' },
      tags: ['fault', 'PRIVATE_TAG'],
    },
  };
  const prompt = buildReplayReviewPrompt(task, snapshot, redactor);
  assert.match(prompt, /acme\/core/);
  assert.match(prompt, /Pull request: #42/);
  assert.match(prompt, /src\/handler\.ts/);
  assert.match(prompt, /"verdict":"must_fix"\|"clean"/);
  assert.match(prompt, /\[REDACTED\]/);
  assert.equal(prompt.includes(secret), false);
  for (const forbidden of ['expected', 'PRIVATE_EXPECTED_MARKER', 'PRIVATE_ATTRIBUTION_EVIDENCE', 'PRIVATE_TAG', 'ground_truth', 'outcome_kinds', 'merged_at', 'attributions']) {
    assert.equal(prompt.includes(forbidden), false, `prompt leaked ${forbidden}`);
  }
});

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

test('security_scan output contract validates blocked and findings and rejects bad shapes', async () => {
  const { validateSecurityScanOutput } = await import('../../../../dist/eval/replay/targets.js');
  const good = validateSecurityScanOutput(JSON.stringify({
    blocked: true,
    extra: 'ignored',
    findings: [{ title: 'Leaked token', severity: 'high', body: 'A credential was added.', format: 'inline', path: 'src/a.ts', line: 3 }],
  }));
  assert.equal(good.ok, true);
  assert.deepEqual(good.value, {
    blocked: true,
    findings: [{ title: 'Leaked token', severity: 'high', body: 'A credential was added.', format: 'inline', path: 'src/a.ts', line: 3 }],
  });
  assert.equal('extra' in good.value, false);
  assert.deepEqual(validateSecurityScanOutput('{'), { ok: false, error: 'replay_output_invalid_json' });
  assert.deepEqual(validateSecurityScanOutput('{"blocked":"yes","findings":[]}'), { ok: false, error: 'replay_output_invalid_blocked' });
  assert.deepEqual(validateSecurityScanOutput('{"blocked":false,"findings":{}}'), { ok: false, error: 'replay_output_invalid_findings' });
  assert.deepEqual(validateSecurityScanOutput('{"blocked":false,"findings":[{"body":""}]}'), { ok: false, error: 'replay_output_invalid_findings' });
});

test('risk_classifier output requires a valid level and explicit allowed risk types', async () => {
  const { validateRiskClassifierOutput } = await import('../../../../dist/eval/replay/targets.js');
  const allowed = ['platform:unclassified', 'project:auth'];
  const good = validateRiskClassifierOutput(JSON.stringify({
    risk_level: 'high', risk_types: ['project:auth', 'platform:unclassified', 'project:auth'], extra: 'drop',
  }), allowed);
  assert.equal(good.ok, true);
  assert.deepEqual(good.value, { risk_level: 'high', risk_types: ['project:auth', 'platform:unclassified'] });
  assert.deepEqual(validateRiskClassifierOutput('{"risk_level":"critical","risk_types":[]}', allowed), { ok: false, error: 'replay_output_invalid_risk_level' });
  assert.deepEqual(validateRiskClassifierOutput('{"risk_level":"high","risk_types":[]}', allowed), { ok: false, error: 'replay_output_invalid_risk_types' });
  assert.deepEqual(validateRiskClassifierOutput('{"risk_level":"medium","risk_types":["unknown:type"]}', allowed), { ok: false, error: 'replay_output_unknown_risk_type' });
  assert.deepEqual(validateRiskClassifierOutput('{"risk_level":"low","risk_types":"none"}', allowed), { ok: false, error: 'replay_output_invalid_risk_types' });
  assert.deepEqual(validateRiskClassifierOutput('{"risk_level":"low","risk_types":[]}', allowed), { ok: true, value: { risk_level: 'low', risk_types: [] } });
});

test('ground truth mapping is explicit, keyword-driven and supports task-level overrides', async () => {
  const { securityClassesForExpected, riskTypesForExpected } = await import('../../../../dist/eval/replay/targets.js');
  assert.deepEqual(securityClassesForExpected({ outcome_kinds: ['revert'], attributions: [] }), []);
  assert.deepEqual(
    securityClassesForExpected({ outcome_kinds: ['incident_issue'], attributions: [{ evidence_type: 'security', evidence_ref: 'credential exposure CVE' }] }),
    ['credential_exposure', 'dependency_vulnerability'],
  );
  assert.deepEqual(securityClassesForExpected({ security_classes: ['custom_class'] }), ['custom_class']);
  assert.deepEqual(securityClassesForExpected({ security_classes: [] }), []);
  const allowed = ['platform:unclassified', 'project:auth'];
  assert.deepEqual(riskTypesForExpected({ outcome_kinds: ['revert'] }, allowed), ['platform:unclassified']);
  assert.deepEqual(riskTypesForExpected({ outcome_kinds: ['unknown_future_kind'] }, allowed), []);
  assert.deepEqual(riskTypesForExpected({ risk_types: ['project:auth', 'not:allowed'] }, allowed), ['project:auth']);
});

test('deterministic security scan detects workflow changes, conflict markers and redaction markers', async () => {
  const { deterministicSecurityScan } = await import('../../../../dist/eval/replay/targets.js');
  const snapshot = {
    id: 'snap-1', repository_id: 'repo-1', pr_number: 1, head_sha: HEAD,
    files: [
      { path: '.github/workflows/ci.yml', previous_path: null, status: 'modified', additions: 1, deletions: 1, changes: 2, patch: '@@ -1,1 +1,2 @@\n-old\n+new', patch_truncated: false, binary: false },
      { path: 'src/a.ts', previous_path: null, status: 'modified', additions: 2, deletions: 0, changes: 2, patch: '@@ -10,0 +11,2 @@\n+const marker = "<<<<<<<";\n+<<<<<<< HEAD\n+const token = "[REDACTED]";', patch_truncated: false, binary: false },
      { path: 'src/clean.ts', previous_path: null, status: 'modified', additions: 1, deletions: 0, changes: 1, patch: '@@ -1,0 +1,1 @@\n+export const ok = true;', patch_truncated: false, binary: false },
    ],
    omitted_files: [], truncated: false,
    stats: { file_count_total: 3, file_count_included: 3, additions: 4, deletions: 1, patch_bytes: 100, omitted_count: 0, binary_count: 0, renamed_count: 0, removed_count: 0 },
    fingerprint: 'f', fetched_at: '2026-12-01T00:00:00Z',
  };
  const scan = deterministicSecurityScan(snapshot);
  assert.equal(scan.blocked, true);
  assert.deepEqual(scan.findings.map(f => [f.path, f.line, f.title]), [
    ['.github/workflows/ci.yml', 1, 'Workflow file changed'],
    ['src/a.ts', 12, 'Unresolved conflict marker added'],
    ['src/a.ts', 13, 'Redacted secret material added'],
  ]);
  assert.deepEqual(deterministicSecurityScan({ ...snapshot, files: [snapshot.files[2]] }), { blocked: false, findings: [] });
});

test('security and risk prompts carry redacted data and allowed ids but never expected labels', async () => {
  const { buildReplaySecurityScanPrompt, buildReplayRiskClassifierPrompt } = await import('../../../../dist/eval/replay/prompt.js');
  const redactor = new Redactor();
  const secret = 'SECRET_TOKEN_VALUE_12345';
  redactor.add(secret);
  const snapshot = buildReplaySnapshot([
    { filename: 'src/handler.ts', status: 'modified', additions: 1, deletions: 1, patch: `-const old = 1;\n+const token = "${secret}";` },
  ], { redact: value => redactReplayText(value, redactor) });
  const task = {
    title: 'PR ' + secret,
    context: {
      kind: 'pr_outcome_eval', repository_full_name: 'acme/core', pr_number: 42, title: 'Fix ' + secret,
      base_ref: 'main', head_ref: 'feat/x', head_sha: HEAD, changed_files: 1, additions: 1, deletions: 1,
      ground_truth: 'fault', outcome_kinds: ['revert'], expected: { marker: 'PRIVATE_EXPECTED_MARKER' },
      attributions: [{ evidence_ref: 'PRIVATE_ATTRIBUTION_EVIDENCE' }],
    },
  };
  const securityPrompt = buildReplaySecurityScanPrompt(task, snapshot, redactor);
  assert.match(securityPrompt, /"blocked":true\|false/);
  assert.equal(securityPrompt.includes(secret), false);
  const riskPrompt = buildReplayRiskClassifierPrompt(task, snapshot, redactor, [
    { id: 'platform:unclassified', name: 'Unclassified', description: 'Fallback risk type.' },
    { id: 'project:auth', name: 'Auth changes' },
  ]);
  assert.match(riskPrompt, /"risk_level":"low"\|"medium"\|"high"/);
  assert.match(riskPrompt, /platform:unclassified/);
  assert.match(riskPrompt, /project:auth: Auth changes/);
  for (const prompt of [securityPrompt, riskPrompt]) {
    for (const forbidden of ['PRIVATE_EXPECTED_MARKER', 'PRIVATE_ATTRIBUTION_EVIDENCE', 'ground_truth', 'expected']) {
      assert.equal(prompt.includes(forbidden), false, `prompt leaked ${forbidden}`);
    }
  }
});

test('all targets expose a normalized verdict alongside target-native observed fields', async () => {
  const { replayObservedForTarget, replayVerdictForTarget } = await import('../../../../dist/eval/replay/targets.js');
  const blocked = replayObservedForTarget('security_scan_ai', 'raw', { blocked: true, findings: [] });
  assert.deepEqual(blocked, { output: 'raw', verdict: 'must_fix', blocked: true, findings: [] });
  assert.equal(replayVerdictForTarget('security_scan_deterministic', { blocked: false, findings: [] }), 'clean');
  assert.equal(replayVerdictForTarget('risk_classifier', { risk_level: 'high', risk_types: ['platform:unclassified'] }), 'must_fix');
  assert.equal(replayVerdictForTarget('risk_classifier', { risk_level: 'medium', risk_types: [] }), 'clean');
  assert.deepEqual(
    replayObservedForTarget('risk_classifier', 'raw', { risk_level: 'high', risk_types: ['platform:unclassified'] }),
    { output: 'raw', verdict: 'must_fix', risk_level: 'high', risk_types: ['platform:unclassified'] },
  );
});

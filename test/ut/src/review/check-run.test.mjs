// #133: the launchpad/code-review Check Run verdict is deterministic and reuses the pre-scan result.
import test from 'node:test';
import assert from 'node:assert/strict';
import { codeReviewCheckOutput, CODE_REVIEW_CHECK_NAME } from '../../../../dist/review/check-run.js';

const scan = (status, findings = [], extra = {}) => ({
  version: 1, scanner: 'deterministic-pre-scan', status,
  base_sha: 'a'.repeat(40), head_sha: 'b'.repeat(40), comparison_base_sha: 'a'.repeat(40),
  changed_files: 2, scanned_files: 2, findings, truncated: false, skipped_files: [], ...extra,
});
const headSha = 'b'.repeat(40);

test('a review with no actionable findings and a passing scan is green', () => {
  const out = codeReviewCheckOutput({ headSha, source: 'review', totalFindings: 2, actionableFindings: 0, scan: scan('pass') });
  assert.equal(CODE_REVIEW_CHECK_NAME, 'launchpad/code-review');
  assert.equal(out.conclusion, 'success');
  assert.match(out.summary, /review_scan.*pass/);
  assert.match(out.summary, /0 条阻塞缺陷/);
});

test('actionable review findings or pre-scan issues turn the check action_required', () => {
  const finding = { rule: 'credential_pattern', severity: 'high', path: 'src/config.ts', message: 'token' };
  const actionable = codeReviewCheckOutput({ headSha, source: 'review', totalFindings: 1, actionableFindings: 1, scan: scan('pass') });
  assert.equal(actionable.conclusion, 'action_required');
  const scanned = codeReviewCheckOutput({ headSha, source: 'review', totalFindings: 0, actionableFindings: 0, scan: scan('issues', [finding]) });
  assert.equal(scanned.conclusion, 'action_required');
  assert.match(scanned.summary, /credential_pattern src\/config\.ts/);
});

test('an unavailable pre-scan is reported but does not block the check by itself', () => {
  const out = codeReviewCheckOutput({ headSha, source: 'review', totalFindings: 0, actionableFindings: 0, scan: scan('unavailable', [], { reason: 'missing_base_sha' }) });
  assert.equal(out.conclusion, 'success');
  assert.match(out.summary, /unavailable/);
  assert.match(out.summary, /missing_base_sha/);
});

test('a Bot PR check run is green only after internal QA passes', () => {
  assert.equal(codeReviewCheckOutput({ headSha, source: 'bot', qaOutcome: 'pass' }).conclusion, 'success');
  assert.equal(codeReviewCheckOutput({ headSha, source: 'bot', qaOutcome: 'pass_with_issues' }).conclusion, 'success');
  assert.equal(codeReviewCheckOutput({ headSha, source: 'bot', qaOutcome: 'fail' }).conclusion, 'action_required');
  assert.equal(codeReviewCheckOutput({ headSha, source: 'bot', qaOutcome: null }).conclusion, 'action_required');
});

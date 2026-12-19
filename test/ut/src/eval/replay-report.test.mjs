import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildReplayMetrics,
  replayLatencyPercentiles,
  summarizeReplayUsage,
} from '../../../../dist/eval/replay/storage.js';

const result = (split, kind, status, extra = {}) => ({
  split, kind, status, eligible: true, truncated: false, skip_reason: null, verdict: null, ...extra,
});

test('metrics split recall and false-block-rate exclude stale, ineligible, failed and truncated tasks', () => {
  const results = [
    // test: three evaluated + one truncated scored + one failed + one stale skip
    result('test', 'fault', 'scored', { verdict: 'must_fix' }),
    result('test', 'safe', 'scored', { verdict: 'must_fix' }),
    result('test', 'safe', 'scored', { verdict: 'clean' }),
    result('test', 'fault', 'scored', { verdict: 'must_fix', truncated: true }),
    result('test', 'fault', 'failed', { eligible: true }),
    result('test', 'fault', 'skipped', { eligible: false, skip_reason: 'stale_pr' }),
    // train: one evaluated safe + one truncated safe
    result('train', 'safe', 'scored', { verdict: 'clean' }),
    result('train', 'safe', 'scored', { verdict: 'clean', truncated: true }),
    // validation: one ineligible skip + one truncated scored fault (no evaluated denominator)
    result('validation', 'fault', 'skipped', { eligible: false, skip_reason: 'ineligible' }),
    result('validation', 'fault', 'scored', { verdict: 'must_fix', truncated: true }),
  ];
  const metrics = buildReplayMetrics(results);
  assert.equal(metrics.primary_split, 'test');
  assert.deepEqual(metrics.test.recall, { numerator: 1, denominator: 1, rate: 1 });
  assert.deepEqual(metrics.test.false_block_rate, { numerator: 1, denominator: 2, rate: 0.5 });
  assert.deepEqual(metrics.test.coverage, {
    total: 6, eligible: 5, succeeded: 4, failed: 1, skipped: 1, evaluated: 3, truncated: 1,
    stale_pr: 1, ineligible: 0, no_contract: 0, out_of_scope: 0,
    evaluated_rate: 0.5, truncated_rate: 1 / 6, failure_rate: 1 / 6,
  });

  assert.deepEqual(metrics.train.recall, { numerator: 0, denominator: 0, rate: null });
  assert.deepEqual(metrics.train.false_block_rate, { numerator: 0, denominator: 1, rate: 0 });
  assert.deepEqual(metrics.train.coverage, {
    total: 2, eligible: 2, succeeded: 2, failed: 0, skipped: 0, evaluated: 1, truncated: 1,
    stale_pr: 0, ineligible: 0, no_contract: 0, out_of_scope: 0,
    evaluated_rate: 0.5, truncated_rate: 0.5, failure_rate: 0,
  });

  assert.deepEqual(metrics.validation.recall, { numerator: 0, denominator: 0, rate: null });
  assert.deepEqual(metrics.validation.false_block_rate, { numerator: 0, denominator: 0, rate: null });
  assert.deepEqual(metrics.validation.coverage, {
    total: 2, eligible: 1, succeeded: 1, failed: 0, skipped: 1, evaluated: 0, truncated: 1,
    stale_pr: 0, ineligible: 1, no_contract: 0, out_of_scope: 0,
    evaluated_rate: 0, truncated_rate: 0.5, failure_rate: 0,
  });

  assert.deepEqual(metrics.overall.recall, { numerator: 1, denominator: 1, rate: 1 });
  assert.deepEqual(metrics.overall.false_block_rate, { numerator: 1, denominator: 3, rate: 1 / 3 });
  assert.deepEqual(metrics.overall.coverage, {
    total: 10, eligible: 8, succeeded: 7, failed: 1, skipped: 2, evaluated: 4, truncated: 3,
    stale_pr: 1, ineligible: 1, no_contract: 0, out_of_scope: 0,
    evaluated_rate: 0.4, truncated_rate: 0.3, failure_rate: 0.1,
  });
});

test('replay usage ledger aggregates tokens, costs, unpriced calls, failure rate and nearest-rank latency', () => {
  const rows = [
    { state: 'received', duration_ms: 100, cost: 0.1, currency: 'USD', input_tokens: 10, output_tokens: 5, cached_input_tokens: 2 },
    { state: 'received', duration_ms: 300, cost: null, currency: null, input_tokens: 20, output_tokens: 10, cached_input_tokens: 0 },
    { state: 'failed', duration_ms: null, cost: null, currency: null, input_tokens: null, output_tokens: null, cached_input_tokens: null },
    { state: 'cancelled', duration_ms: null, cost: null, currency: null, input_tokens: null, output_tokens: null, cached_input_tokens: null },
  ];
  const totals = summarizeReplayUsage(rows);
  assert.equal(totals.calls, 4);
  assert.equal(totals.received, 2);
  assert.equal(totals.failed, 1);
  assert.equal(totals.timeout, 0);
  assert.equal(totals.cancelled, 1);
  assert.equal(totals.input_tokens, 30);
  assert.equal(totals.output_tokens, 15);
  assert.equal(totals.cached_input_tokens, 2);
  assert.equal(totals.calls_without_usage, 2);
  assert.equal(totals.unpriced_requests, 1);
  assert.equal(totals.failure_rate, 0.5);
  assert.deepEqual(totals.latency_ms, { samples: 2, p50_ms: 100, p95_ms: 300 });
  assert.deepEqual(totals.costs, [{ currency: 'USD', amount: 0.1 }]);

  const empty = summarizeReplayUsage([]);
  assert.deepEqual(empty.latency_ms, { samples: 0, p50_ms: null, p95_ms: null });
  assert.equal(empty.input_tokens, null);
  assert.equal(empty.failure_rate, null);
  assert.deepEqual(empty.costs, []);
  assert.deepEqual(replayLatencyPercentiles([100, 200, 300, 400]), { samples: 4, p50_ms: 200, p95_ms: 400 });
  assert.deepEqual(replayLatencyPercentiles([]), { samples: 0, p50_ms: null, p95_ms: null });
});

test('per-risk metrics exclude tasks without mappable labels and only count eligible scored non-truncated results', async () => {
  const { buildReplayRiskMetrics } = await import('../../../../dist/eval/replay/storage.js');
  const entry = (extra) => ({
    split: 'test', kind: 'fault', status: 'scored', eligible: true, truncated: false, out_of_scope: false,
    scope_tags: ['platform:unclassified'], output_risk_types: [], ...extra,
  });
  const metrics = buildReplayRiskMetrics([
    entry({ output_risk_types: ['platform:unclassified'] }),
    entry({ output_risk_types: [] }),
    entry({ kind: 'safe', scope_tags: [], output_risk_types: [] }), // no label: overall only
    entry({ output_risk_types: ['platform:unclassified'], truncated: true }),
    entry({ output_risk_types: ['platform:unclassified'], eligible: false }),
    entry({ kind: 'safe', scope_tags: ['project:auth'], output_risk_types: ['project:auth'] }),
  ]);
  assert.deepEqual(metrics.test['platform:unclassified'], {
    recall: { numerator: 1, denominator: 2, rate: 0.5 },
    false_block_rate: { numerator: 0, denominator: 0, rate: null },
  });
  assert.deepEqual(metrics.test['project:auth'], {
    recall: { numerator: 0, denominator: 0, rate: null },
    false_block_rate: { numerator: 1, denominator: 1, rate: 1 },
  });
  assert.equal(metrics.overall['platform:unclassified'].recall.denominator, 2);
  assert.deepEqual(metrics.train, {});
});

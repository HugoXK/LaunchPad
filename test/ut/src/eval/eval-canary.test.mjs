import test from 'node:test';
import assert from 'node:assert/strict';
import { decideEvalCanary } from '../../../../dist/eval/canary.js';

function arm(arm, overrides = {}) {
  return {
    arm, assignments: overrides.recorded ?? 0, recorded: 0, delivered: 0, failed: 0,
    quality_failures: 0, safety_failures: 0, signatures: {}, errors: {}, ...overrides,
  };
}

function evidence(control, candidate, contaminated = false) {
  return { cohort_id: 'cohort-1', control: arm('control', control), candidate: arm('candidate', candidate), contaminated };
}

test('too little evidence is insufficient, never a rejection', () => {
  const verdict = decideEvalCanary('review', evidence(
    { recorded: 5, delivered: 5, quality_failures: 5 },
    { recorded: 5, delivered: 0, quality_failures: 0 },
  ));
  assert.equal(verdict.decision, 'insufficient');
  assert.deepEqual(verdict.reasons, ['not_enough_samples']);
  assert.equal(verdict.min_samples, 30);
});

test('a candidate that fell back to control contaminates the experiment', () => {
  const verdict = decideEvalCanary('review', evidence(
    { recorded: 40, delivered: 40 },
    { recorded: 40, delivered: 40 },
    true,
  ));
  assert.equal(verdict.decision, 'insufficient');
  assert.deepEqual(verdict.reasons, ['candidate_version_fallback']);
});

test('a reviewer candidate that halves ignored findings is promoted', () => {
  const verdict = decideEvalCanary('review', evidence(
    { recorded: 40, delivered: 40, quality_failures: 20 },
    { recorded: 40, delivered: 40, quality_failures: 8 },
  ));
  assert.equal(verdict.decision, 'promote');
  assert.deepEqual(verdict.reasons, ['strict_improvement']);
  assert.equal(verdict.primary.metric, 'review_quality_rate');
  assert.equal(verdict.primary.better, 'lower');
  assert.equal(verdict.primary.control, 0.5);
  assert.equal(verdict.primary.candidate, 0.2);
  assert.equal(verdict.primary.delta, 0.3);
  assert.equal(verdict.primary.required_delta, 0.05);
});

test('a small improvement inside the delta is a hold, not a promotion', () => {
  const flat = decideEvalCanary('review', evidence(
    { recorded: 40, delivered: 40, quality_failures: 20 },
    { recorded: 40, delivered: 40, quality_failures: 18 },
  ));
  assert.equal(flat.decision, 'hold');
  assert.deepEqual(flat.reasons, ['no_strict_improvement']);
  assert.equal(flat.primary.delta, 0.05);

  const strict = decideEvalCanary('review', evidence(
    { recorded: 40, delivered: 40, quality_failures: 20 },
    { recorded: 40, delivered: 40, quality_failures: 17 },
  ), { min_delta: 0.1, noise_band: 0.05 });
  assert.equal(strict.decision, 'hold');
  assert.equal(strict.primary.required_delta, 0.1);
  assert.equal(strict.primary.delta, 0.075);
});

test('the larger of min_delta and the noise band is the promotion bar', () => {
  const verdict = decideEvalCanary('review', evidence(
    { recorded: 40, delivered: 40, quality_failures: 10 },
    { recorded: 40, delivered: 40, quality_failures: 10 },
  ), { min_delta: 0.01, noise_band: 0.2 });
  assert.equal(verdict.primary.required_delta, 0.2);
  assert.equal(verdict.decision, 'hold');
});

test('a failure regression rolls back even when the primary metric improves', () => {
  const verdict = decideEvalCanary('review', evidence(
    { recorded: 40, delivered: 40, failed: 4, quality_failures: 20 },
    { recorded: 40, delivered: 40, failed: 10, quality_failures: 2 },
  ));
  assert.equal(verdict.decision, 'rollback');
  assert.ok(verdict.reasons.includes('failure_regression'));
});

test('a delivery regression rolls back', () => {
  const verdict = decideEvalCanary('development', evidence(
    { recorded: 40, delivered: 40 },
    { recorded: 40, delivered: 30 },
  ));
  assert.equal(verdict.decision, 'rollback');
  assert.ok(verdict.reasons.includes('delivery_regression'));
});

test('a candidate-only error code is a rollback signal', () => {
  const verdict = decideEvalCanary('review', evidence(
    { recorded: 40, delivered: 40, failed: 3, quality_failures: 20 },
    { recorded: 40, delivered: 40, failed: 3, quality_failures: 20, errors: { acceptance_failed: 3 } },
  ));
  assert.equal(verdict.decision, 'rollback');
  assert.deepEqual(verdict.reasons, ['new_error_code:acceptance_failed']);
});

test('a closed-unmerged safety regression rolls back', () => {
  const verdict = decideEvalCanary('review', evidence(
    { recorded: 40, delivered: 40, safety_failures: 2, quality_failures: 20 },
    { recorded: 40, delivered: 40, safety_failures: 8, quality_failures: 2 },
  ));
  assert.equal(verdict.decision, 'rollback');
  assert.ok(verdict.reasons.includes('safety_regression'));
});

test('any observed closed-unmerged increase rolls back, even inside the noise band', () => {
  const verdict = decideEvalCanary('review', evidence(
    { recorded: 100, delivered: 100, safety_failures: 0, quality_failures: 50 },
    { recorded: 100, delivered: 100, safety_failures: 1, quality_failures: 20 },
  ));
  assert.equal(verdict.decision, 'rollback');
  assert.deepEqual(verdict.reasons, ['safety_regression']);
});

test('a candidate that fails every early task is stopped before the full sample', () => {
  const verdict = decideEvalCanary('review', evidence(
    { recorded: 40, delivered: 40, failed: 0 },
    { recorded: 10, delivered: 0, failed: 10 },
  ));
  assert.equal(verdict.decision, 'rollback');
  assert.deepEqual(verdict.reasons, ['catastrophic_failure']);
});

test('development and request use their own primary metric', () => {
  const development = decideEvalCanary('development', evidence(
    { recorded: 40, delivered: 10 },
    { recorded: 40, delivered: 30 },
  ));
  assert.equal(development.decision, 'promote');
  assert.equal(development.primary.metric, 'delivery_rate');
  assert.equal(development.primary.better, 'higher');
  assert.equal(development.primary.delta, 0.5);

  const request = decideEvalCanary('request', evidence(
    { recorded: 40, delivered: 20, failed: 20 },
    { recorded: 40, delivered: 35, failed: 5 },
  ));
  assert.equal(request.decision, 'promote');
  assert.equal(request.primary.metric, 'failure_rate');
  assert.equal(request.primary.delta, 0.375);
});

test('invalid policy values are rejected', () => {
  assert.throws(() => decideEvalCanary('review', evidence({ recorded: 40 }, { recorded: 40 }), { min_samples: 0 }), /eval_invalid_min_samples/);
  assert.throws(() => decideEvalCanary('review', evidence({ recorded: 40 }, { recorded: 40 }), { min_delta: 2 }), /eval_invalid_min_delta/);
  assert.throws(() => decideEvalCanary('review', evidence({ recorded: 40 }, { recorded: 40 }), { min_new_error_count: 0 }), /eval_invalid_min_new_error_count/);
});

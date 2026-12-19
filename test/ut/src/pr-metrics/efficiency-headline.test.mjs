import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EFFICIENCY_MIN_MERGED_PRS,
  EFFICIENCY_YELLOW_RATIO,
  buildEfficiencyHeadline,
} from '../../../../dist/pr-metrics/efficiency.js';

const windowRange = {
  from: '2026-11-19T00:00:00.000Z', to: '2026-12-19T00:00:00.000Z',
  baseline_from: '2026-10-20T00:00:00.000Z', baseline_to: '2026-11-19T00:00:00.000Z',
};

function observability({
  merged = 12,
  ready = 6, readyBaseline = 8,
  ttfr = 3, ttfrBaseline = 2.5,
  roundTrip = 2, roundTripBaseline = 2,
  roundsP95 = 2, roundsBaselineP95 = 2,
  readySamples = 12, ttfrSamples = 12,
  aiAvailable = true, adopt = 75, dismiss = 25, mustFix = 80, findings = 8,
  adoptBaseline = 90, dismissBaseline = 10, findingsBaseline = 9,
  ciAvailable = true, firstPass = 80, rerunWaste = 10, runs = 5,
  firstPassBaseline = 90, rerunWasteBaseline = 5, runsBaseline = 6,
  from = windowRange.from, to = windowRange.to,
} = {}) {
  return {
    window: { from, to },
    funnel: { merged_default: merged },
    dwell: {
      ready_to_merge: { p50_hours: ready, p90_hours: ready === null ? null : ready * 1.5, samples: readySamples },
      ttfr: { p50_hours: ttfr, samples: ttfrSamples },
      review_to_approval: { p50_hours: roundTrip },
      review_rounds: { p95: roundsP95 },
    },
    ai_review: {
      available: aiAvailable,
      resolution_rate_pct: aiAvailable ? adopt : null,
      dismissed_rate_pct: aiAvailable ? dismiss : null,
      must_fix_resolution_rate_pct: aiAvailable ? mustFix : null,
      findings_total: aiAvailable ? findings : 0,
    },
    ci_gate: {
      available: ciAvailable,
      first_pass_rate_pct: ciAvailable ? firstPass : null,
      rerun_waste_rate_pct: ciAvailable ? rerunWaste : null,
      runs: ciAvailable ? runs : 0,
    },
  };
}

function baseline(overrides = {}) {
  return observability({ from: windowRange.baseline_from, to: windowRange.baseline_to, ...overrides });
}
const byKey = headline => Object.fromEntries(headline.metrics.map(m => [m.key, m]));

test('headline lamps compare current against the immediately preceding baseline window', () => {
  const headline = buildEfficiencyHeadline(
    observability(),
    baseline({ ready: 8, ttfr: 2.5, dismiss: 10, adopt: 90, firstPass: 90, rerunWaste: 5 }),
    '30d', 30, { rollbackEscape: false },
  );
  assert.equal(headline.window.name, '30d');
  assert.equal(headline.window.days, 30);
  assert.equal(headline.window.from, windowRange.from);
  assert.equal(headline.window.baseline_to, windowRange.from);
  assert.equal(headline.merged_current, 12);
  assert.equal(headline.merged_baseline, 12);
  assert.equal(headline.sufficient, true);
  assert.equal(headline.rollback_escape, false);
  const m = byKey(headline);
  assert.deepEqual(Object.keys(m), ['ready_to_merge', 'review_round_trip', 'ai_review_dismissal', 'ci_first_pass']);

  // lower_is_better: 6h vs 8h = 0.75 -> green.
  assert.equal(m.ready_to_merge.status, 'green');
  assert.equal(m.ready_to_merge.ratio, 0.75);
  // lower_is_better: 3h vs 2.5h = 1.2 -> yellow (<= 1.25).
  assert.equal(m.review_round_trip.status, 'yellow');
  assert.equal(m.review_round_trip.ratio, 1.2);
  assert.equal(m.review_round_trip.details.round_trip_hours, 2);
  // lower_is_better: 25% vs 10% = 2.5 -> red.
  assert.equal(m.ai_review_dismissal.status, 'red');
  assert.equal(m.ai_review_dismissal.ratio, 2.5);
  assert.equal(m.ai_review_dismissal.details.adoption_rate_pct, 75);
  // higher_is_better: 80% vs 90% -> 90/80 = 1.125 -> yellow.
  assert.equal(m.ci_first_pass.status, 'yellow');
  assert.equal(m.ci_first_pass.ratio, 1.13);
});

test('thresholds: green at/below baseline, yellow up to 1.25x, red above 1.25x, and rollback/escape forces red', () => {
  assert.equal(EFFICIENCY_MIN_MERGED_PRS, 10);
  assert.equal(EFFICIENCY_YELLOW_RATIO, 1.25);
  const boundary = buildEfficiencyHeadline(
    observability({ ready: 10.0, ttfr: 2.5, dismiss: 12.5, firstPass: 80 }),
    baseline({ ready: 10.0, ttfr: 2.0, dismiss: 10, firstPass: 80 }),
    '30d', 30, { rollbackEscape: false },
  );
  const m = byKey(boundary);
  assert.equal(m.ready_to_merge.status, 'green', 'equal to baseline is green');
  assert.equal(m.review_round_trip.status, 'yellow', 'exactly 1.25x is still yellow');
  assert.equal(m.ai_review_dismissal.status, 'yellow', 'exactly 1.25x is still yellow');
  assert.equal(m.ci_first_pass.status, 'green', 'equal to baseline is green');

  const red = buildEfficiencyHeadline(
    observability({ ready: 12.6 }),
    baseline({ ready: 10 }),
    '30d', 30, { rollbackEscape: false },
  );
  assert.equal(byKey(red).ready_to_merge.status, 'red');

  const rollback = buildEfficiencyHeadline(
    observability(),
    baseline({ ready: 8, ttfr: 2.5, dismiss: 10, adopt: 90, firstPass: 90, rerunWaste: 5 }),
    '30d', 30, { rollbackEscape: true },
  );
  assert.equal(rollback.rollback_escape, true);
  assert.ok(rollback.metrics.every(metric => metric.status === 'red'), 'rollback/escape forces every lamp red once data is sufficient');
});

test('insufficient data (<10 merged PRs in current or baseline) reports gray and null ratio while keeping details', () => {
  const headline = buildEfficiencyHeadline(
    observability({ merged: 9 }),
    baseline(),
    '30d', 30, { rollbackEscape: true },
  );
  assert.equal(headline.sufficient, false);
  const m = byKey(headline);
  for (const metric of headline.metrics) {
    assert.equal(metric.status, 'gray', metric.key);
    assert.equal(metric.ratio, null, metric.key);
  }
  assert.equal(m.ready_to_merge.value, 6);
  assert.equal(m.ready_to_merge.baseline, 6);
  assert.equal(m.ready_to_merge.sample_count, 12);
  assert.equal(m.ready_to_merge.baseline_sample_count, 12);
});

test('unavailable AI review or CI gate data yields gray lamps with null values', () => {
  const headline = buildEfficiencyHeadline(
    observability({ aiAvailable: false, ciAvailable: false }),
    baseline({ ciAvailable: false }),
    '7d', 7, { rollbackEscape: false },
  );
  const m = byKey(headline);
  assert.equal(m.ai_review_dismissal.value, null);
  assert.equal(m.ai_review_dismissal.baseline, null);
  assert.equal(m.ai_review_dismissal.status, 'gray');
  assert.equal(m.ci_first_pass.value, null);
  assert.equal(m.ci_first_pass.status, 'gray');
});

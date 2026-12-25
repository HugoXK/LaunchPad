import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PR_METRICS_DEFINITIONS_VERSION } from '../../../../dist/pr-metrics/definitions.js';
import { observabilityMetricValue } from '../../../../dist/pr-metrics/observability.js';
import {
  EFFICIENCY_REVIEW_MIN_BASELINE_DAYS,
  EFFICIENCY_REVIEW_MIN_MERGED_PRS,
  EFFICIENCY_REVIEW_SCHEMA,
  EfficiencyReviewValidationError,
  buildEfficiencyReview,
  efficiencyImprovementReached,
  efficiencyReviewCsv,
  parseEfficiencyReviewTargets,
  serializeEfficiencyReview,
} from '../../../../dist/pr-metrics/efficiency-review.js';

const DAY = 86_400_000;
const T = Date.parse('2026-12-25T00:00:00.000Z');
const ISO = ms => new Date(ms).toISOString();
// The windows of the loop: a baseline of 14 days, then an After window of the same length that starts when it ends.
const baselineWindow = { from: ISO(T - 24 * DAY), to: ISO(T - 10 * DAY), days: 14 };
const afterWindow = { from: ISO(T - 10 * DAY), to: ISO(T + 4 * DAY), days: 14 };
const OPTIONS = { initiative: '缩短获批到合入耗时', owner: '@ci-owner', repository_id: 'r1', generated_at: '2026-12-25T02:00:00.000Z' };
const FASTER = { field: 'approval_to_merge', direction: 'decrease', basis: 'relative_pct', threshold: 20 };

/** The observability of one window, reduced to the fields these tests read. */
function observability(window, { merged = 20, opened = 30, approval = 24, approvalSamples = 20, ttfr = 6 } = {}) {
  return {
    definitions_version: PR_METRICS_DEFINITIONS_VERSION,
    window,
    funnel: { merged_default: merged, opened },
    dwell: {
      approval_to_merge: { p50_hours: approval, samples: approvalSamples },
      ttfr: { p50_hours: ttfr, samples: merged },
    },
  };
}

const review = (baseline, after, targets, options = OPTIONS) => buildEfficiencyReview(baseline, after, targets, options);
const target = (artifact, field) => artifact.targets.find(row => row.field === field);

function rejects(param, run) {
  assert.throws(run, error => error instanceof EfficiencyReviewValidationError && error.param === param, `expected a ${param} error`);
}

test('a target passes when its improvement reaches the threshold exactly and fails below it', () => {
  const baseline = observability(baselineWindow);
  const by = after => target(review(baseline, observability(afterWindow, { approval: after }), [FASTER]), 'approval_to_merge');

  const met = by(19.2);
  assert.deepEqual([met.baseline, met.after, met.improvement, met.verdict], [24, 19.2, 20, 'pass']);
  assert.equal(by(19.3).improvement, 19.6);
  assert.equal(by(19.3).verdict, 'fail');

  const hours = after => target(review(baseline, observability(afterWindow, { approval: after }), [{ ...FASTER, basis: 'absolute', threshold: 2 }]), 'approval_to_merge');
  assert.equal(hours(22).verdict, 'pass');
  assert.equal(hours(22.01).verdict, 'fail');

  const opened = observability(baselineWindow, { opened: 100 });
  const more = after => target(review(opened, observability(afterWindow, { opened: after }), [{ field: 'pr_opened', direction: 'increase', basis: 'absolute', threshold: 10 }]), 'pr_opened');
  assert.equal(more(110).improvement, 10);
  assert.equal(more(110).verdict, 'pass');
  assert.equal(more(109.99).verdict, 'fail');
  // A movement against the target is a negative improvement.
  assert.equal(more(90).improvement, -10);
  assert.equal(more(90).verdict, 'fail');
});

test('the verdict is decided on the unrounded improvement, so a shortfall that rounds up to the threshold still fails', () => {
  const relative = (after, threshold) => target(
    review(observability(baselineWindow, { approval: 100 }), observability(afterWindow, { approval: after }), [{ ...FASTER, threshold }]), 'approval_to_merge');
  // 100 -> 90 is an improvement of 10% and passes a target of 10%.
  const met = relative(90, 10);
  assert.deepEqual([met.improvement, met.improvement_exact, met.verdict], [10, 10, 'pass']);
  // 100 -> 90.04 is an improvement of 9.96%: it displays as 10.0 and still fails a target of 10%.
  const short = relative(90.04, 10);
  assert.deepEqual([short.improvement, short.improvement_exact, short.verdict], [10, 9.959999999999994, 'fail']);

  // The same rule for the absolute basis: 24 -> 22.004 hours is 1.996 hours shorter, displayed as 2.
  const hours = target(
    review(observability(baselineWindow), observability(afterWindow, { approval: 22.004 }), [{ ...FASTER, basis: 'absolute', threshold: 2 }]), 'approval_to_merge');
  assert.deepEqual([hours.improvement, hours.improvement_exact, hours.verdict], [2, 1.9959999999999987, 'fail']);

  // Reaching the threshold passes in spite of the floating-point noise of the arithmetic; a real shortfall does not.
  assert.equal(efficiencyImprovementReached(20, 20), true);
  assert.equal(efficiencyImprovementReached(19.999999999999996, 20), true);
  assert.equal(efficiencyImprovementReached(19.999999, 20), false);
  assert.equal(efficiencyImprovementReached(0, 0), true);
  assert.equal(efficiencyImprovementReached(-1e-12, 0), true);
});

test('the artifact carries the deltas of the Before/After comparison and reads the same values it reads', () => {
  const baseline = observability(baselineWindow), after = observability(afterWindow, { approval: 19.3 });
  const row = target(review(baseline, after, [FASTER]), 'approval_to_merge');
  assert.deepEqual(
    [row.absolute_delta, row.relative_delta_pct, row.improvement, row.baseline_samples, row.after_samples],
    [-4.7, -19.6, 19.6, 20, 20],
  );
  assert.deepEqual(observabilityMetricValue(after, 'approval_to_merge'), { value: row.after, samples: row.after_samples });
  assert.deepEqual(observabilityMetricValue(baseline, 'approval_to_merge'), { value: row.baseline, samples: row.baseline_samples });
  assert.deepEqual([row.label, row.unit], ['获批 → 合入耗时', 'hours']);
});

test('a window with fewer than ten merged PRs, a missing value or too few samples is insufficient data, never an implicit pass', () => {
  const few = observability(baselineWindow, { merged: EFFICIENCY_REVIEW_MIN_MERGED_PRS - 1 });
  const enough = observability(baselineWindow, { merged: EFFICIENCY_REVIEW_MIN_MERGED_PRS });
  assert.equal(target(review(few, null, [FASTER]), 'approval_to_merge').reason, 'window_below_min_merges');
  assert.equal(target(review(enough, null, [FASTER]), 'approval_to_merge').reason, 'after_window_not_measured');
  assert.equal(target(review(observability(baselineWindow), observability(afterWindow, { merged: 4 }), [FASTER]), 'approval_to_merge').reason, 'window_below_min_merges');
  assert.equal(target(review(observability(baselineWindow, { approval: null }), observability(afterWindow), [FASTER]), 'approval_to_merge').reason, 'missing_value');
  assert.equal(target(review(observability(baselineWindow), observability(afterWindow, { approval: null }), [FASTER]), 'approval_to_merge').reason, 'missing_value');
  assert.equal(target(review(observability(baselineWindow), observability(afterWindow, { approvalSamples: 9 }), [FASTER]), 'approval_to_merge').reason, 'metric_samples_below_minimum');
  assert.equal(target(review(observability(baselineWindow, { approvalSamples: 10 }), observability(afterWindow, { approval: 19.2, approvalSamples: 10 }), [FASTER]), 'approval_to_merge').verdict, 'pass');
  // A percentage of a zero baseline does not exist; the same movement in hours is a verdict.
  const fromZero = observability(baselineWindow, { approval: 0 }), toTwo = observability(afterWindow, { approval: 2 });
  const inHours = change => ({ ...FASTER, basis: 'absolute', threshold: 2, ...change });
  const relative = row => target(review(fromZero, toTwo, [FASTER]), 'approval_to_merge');
  assert.deepEqual([relative().reason, relative().improvement], ['baseline_zero', null]);
  const hours = change => target(review(fromZero, toTwo, [inHours(change)]), 'approval_to_merge');
  assert.deepEqual([hours({}).improvement, hours({}).verdict], [-2, 'fail']);
  assert.equal(hours({ direction: 'increase' }).verdict, 'pass');
});

test('the Baseline step has no After window: the artifact records the baseline and waits for the measurement', () => {
  const artifact = review(observability(baselineWindow), null, [FASTER]);
  assert.deepEqual(artifact.windows, { baseline: { ...baselineWindow, merged_prs: 20 }, after: null });
  const row = target(artifact, 'approval_to_merge');
  assert.deepEqual([row.baseline, row.after, row.improvement, row.after_samples, row.verdict, row.reason],
    [24, null, null, null, 'insufficient_data', 'after_window_not_measured']);
  assert.equal(artifact.summary.verdict, 'insufficient_data');
});

test('the summary adopts an initiative only when every target passes', () => {
  const baseline = observability(baselineWindow);
  const after = observability(afterWindow, { approval: 19.2, opened: 20 });
  const slower = { field: 'pr_opened', direction: 'increase', basis: 'absolute', threshold: 10 };
  const unmeasured = { ...slower, field: 'ttfr', direction: 'decrease', threshold: 1 };
  assert.deepEqual(review(baseline, after, [FASTER, slower]).summary, { pass: 1, fail: 1, insufficient_data: 0, verdict: 'fail' });
  assert.deepEqual(review(baseline, observability(afterWindow, { approval: 19.2, ttfr: null }), [FASTER, unmeasured]).summary,
    { pass: 1, fail: 0, insufficient_data: 1, verdict: 'insufficient_data' });
  assert.deepEqual(review(baseline, after, [FASTER]).summary, { pass: 1, fail: 0, insufficient_data: 0, verdict: 'pass' });
});

test('the same inputs give the same bytes whatever the registration order, and the schema names itself', () => {
  const baseline = observability(baselineWindow), after = observability(afterWindow, { approval: 19.2 });
  const more = { field: 'pr_opened', direction: 'increase', basis: 'absolute', threshold: 10 };
  const first = review(baseline, after, [more, FASTER]);
  assert.deepEqual(first.targets.map(row => row.field), ['approval_to_merge', 'pr_opened']);
  assert.equal(serializeEfficiencyReview(first), serializeEfficiencyReview(review(baseline, after, [FASTER, more])));
  assert.equal(serializeEfficiencyReview(first), serializeEfficiencyReview(review(baseline, after, [more, FASTER])));
  assert.deepEqual(Object.keys(first), ['schema', 'definitions_version', 'generated_at', 'initiative', 'owner', 'repository_id', 'windows', 'minimum_merged_prs', 'summary', 'targets']);
  assert.equal(first.schema, EFFICIENCY_REVIEW_SCHEMA);
  assert.equal(first.generated_at, OPTIONS.generated_at);
  assert.equal(first.definitions_version, PR_METRICS_DEFINITIONS_VERSION);
  assert.ok(serializeEfficiencyReview(first).endsWith('}\n'));
  // No negative zero reaches the artifact.
  const flat = review(observability(baselineWindow), observability(afterWindow), [FASTER]);
  const flatRow = target(flat, 'approval_to_merge');
  assert.deepEqual([flatRow.absolute_delta, flatRow.relative_delta_pct, flatRow.improvement], [0, 0, 0]);
  assert.equal(target(flat, 'approval_to_merge').verdict, 'fail');
});

test('unknown, incomparable and duplicate fields are rejected, as are malformed thresholds and registrations', () => {
  const baseline = observability(baselineWindow);
  const bad = targets => () => review(baseline, null, targets);
  rejects('target', bad([]));
  rejects('target', bad([{ ...FASTER, field: 'merge_time_p90' }]));
  rejects('target', bad([{ ...FASTER, field: 'wip_open' }]));
  rejects('target', bad([FASTER, { ...FASTER, threshold: 1 }]));
  rejects('target', bad([{ ...FASTER, direction: 'down' }]));
  rejects('target', bad([{ ...FASTER, basis: 'percent' }]));
  rejects('target', bad([{ ...FASTER, threshold: -1 }]));
  rejects('target', bad([{ ...FASTER, threshold: Number.NaN }]));
  rejects('target', () => parseEfficiencyReviewTargets(['approval_to_merge:decrease:relative_pct:20', 'pr_opened:up:absolute:1']));
  rejects('target', () => parseEfficiencyReviewTargets(['approval_to_merge:decrease:relative_pct:']));
  rejects('target', () => parseEfficiencyReviewTargets(['approval_to_merge:decrease:relative_pct:20:extra']));
  rejects('initiative', () => review(baseline, null, [FASTER], { ...OPTIONS, initiative: ' ' }));
  rejects('owner', () => review(baseline, null, [FASTER], { ...OPTIONS, owner: '' }));
  rejects('repository_id', () => review(baseline, null, [FASTER], { ...OPTIONS, repository_id: undefined }));
  rejects('generated_at', () => review(baseline, null, [FASTER], { ...OPTIONS, generated_at: 'today' }));
  assert.deepEqual(parseEfficiencyReviewTargets(['approval_to_merge:decrease:relative_pct:20', 'pr_opened:increase:absolute:0']), [
    { field: 'approval_to_merge', direction: 'decrease', basis: 'relative_pct', threshold: 20 },
    { field: 'pr_opened', direction: 'increase', basis: 'absolute', threshold: 0 },
  ]);
  assert.ok(EfficiencyReviewValidationError.prototype instanceof Error);
});

test('the windows must satisfy the loop: a baseline of at least 14 days, then an After window of the same length', () => {
  const short = { from: ISO(T - 17 * DAY), to: ISO(T - 10 * DAY), days: 7 };
  rejects('baseline_window', () => review(observability(short), null, [FASTER]));
  rejects('baseline_window', () => review(observability({ from: ISO(T - 10 * DAY), to: ISO(T - 10 * DAY), days: 0 }), null, [FASTER]));
  assert.equal(review(observability({ from: ISO(T - (10 + EFFICIENCY_REVIEW_MIN_BASELINE_DAYS) * DAY), to: baselineWindow.to, days: EFFICIENCY_REVIEW_MIN_BASELINE_DAYS }), null, [FASTER]).windows.baseline.days, EFFICIENCY_REVIEW_MIN_BASELINE_DAYS);
  const baseline = observability(baselineWindow);
  const longer = { from: afterWindow.from, to: ISO(T + 5 * DAY), days: 15 };
  const earlier = { from: ISO(T - 12 * DAY), to: ISO(T + 2 * DAY), days: 14 };
  rejects('after_window', () => review(baseline, observability(longer), [FASTER]));
  rejects('after_window', () => review(baseline, observability(earlier), [FASTER]));
  rejects('after_window', () => review(baseline, { ...observability(afterWindow), definitions_version: 'older' }, [FASTER]));
  // A gap between the windows is fine: the settle time of step 4.
  const settled = { from: ISO(T - 3 * DAY), to: ISO(T + 11 * DAY), days: 14 };
  assert.deepEqual(review(baseline, observability(settled), [FASTER]).windows.after, { ...settled, merged_prs: 20 });
});

test('the CSV has one row per target, each carrying the artifact, and quotes what needs quoting', () => {
  const baseline = observability(baselineWindow), after = observability(afterWindow, { approval: 19.2 });
  const more = { field: 'pr_opened', direction: 'increase', basis: 'absolute', threshold: 10 };
  const lines = efficiencyReviewCsv(review(baseline, after, [FASTER, more])).split('\r\n');
  assert.equal(lines.at(-1), '');
  assert.equal(lines.length, 1 + 2 + 1);   // header, one row per target, the empty tail
  assert.equal(lines[0], 'schema,initiative,owner,repository_id,definitions_version,generated_at,baseline_from,baseline_to,baseline_merged_prs,after_from,after_to,after_merged_prs,minimum_merged_prs,field,label,direction,basis,threshold,baseline,after,absolute_delta,relative_delta_pct,improvement,improvement_exact,baseline_samples,after_samples,verdict,reason');
  assert.deepEqual(lines[1].split(','), [
    EFFICIENCY_REVIEW_SCHEMA, OPTIONS.initiative, "'@ci-owner", 'r1',   PR_METRICS_DEFINITIONS_VERSION, OPTIONS.generated_at,
    baselineWindow.from, baselineWindow.to, '20', afterWindow.from, afterWindow.to, '20', '10',
    'approval_to_merge', '获批 → 合入耗时', 'decrease', 'relative_pct', '20', '24', '19.2', '-4.8', '-20', '20', '20.000000000000004', '20', '20', 'pass', '',
  ]);
  assert.deepEqual(lines[2].split(',').slice(13), ['pr_opened', 'PR 新建数', 'increase', 'absolute', '10', '30', '30', '0', '0', '0', '0', '', '', 'fail', '']);
  const baselineOnly = efficiencyReviewCsv(review(baseline, null, [FASTER])).split('\r\n')[1].split(',');
  assert.deepEqual(baselineOnly.slice(9, 13), ['', '', '', '10']);
  assert.equal(baselineOnly.at(-2), 'insufficient_data');
  const quoted = efficiencyReviewCsv(review(baseline, after, [FASTER], { ...OPTIONS, initiative: 'CI 提速, 降 Flaky' })).split('\r\n')[1];
  assert.ok(quoted.startsWith(`${EFFICIENCY_REVIEW_SCHEMA},"CI 提速, 降 Flaky",'@ci-owner,r1,`));
});

test('the worked example of the guide is what the generator makes of the same windows', () => {
  const guide = readFileSync(new URL('../../../../docs/features/console-and-workspace.md', import.meta.url), 'utf8');
  const marker = guide.indexOf('<!-- efficiency-review:example -->');
  const block = guide.slice(marker).match(/```json\n([\s\S]*?)```/);
  assert.ok(marker > 0 && block, 'the guide lost its worked example');
  const { field, baseline, after, improvement, improvement_exact, verdict } = target(
    review(observability(baselineWindow, { approval: 50 }), observability(afterWindow, { approval: 40 }), [FASTER]), 'approval_to_merge',
  );
  assert.deepEqual(JSON.parse(block[1]), { field, baseline, after, improvement, improvement_exact, verdict });
});

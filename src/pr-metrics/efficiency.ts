import type {
  CrossRepoEfficiencyHeadline,
  DeliveryObservability,
  DeliveryWindow,
  EfficiencyHeadlineMetric,
  EfficiencyLampStatus,
} from './types.js';

/** Placeholder thresholds adopted by #50 Product/Owner (2026-12-19 06:34Z); values are adjustable initial values. */
export const EFFICIENCY_MIN_MERGED_PRS = 10;
export const EFFICIENCY_YELLOW_RATIO = 1.25;

export interface EfficiencySignals {
  rollbackEscape: boolean;
}

function ratioOf(direction: EfficiencyHeadlineMetric['direction'], value: number, baseline: number): number {
  if (direction === 'lower_is_better') {
    if (baseline <= 0) return value > 0 ? Number.POSITIVE_INFINITY : 1;
    return value / baseline;
  }
  if (baseline <= 0) return 1;
  if (value <= 0) return Number.POSITIVE_INFINITY;
  return baseline / value;
}

function statusOf(
  direction: EfficiencyHeadlineMetric['direction'],
  value: number | null,
  baseline: number | null,
  sufficient: boolean,
  rollbackEscape: boolean,
): { status: EfficiencyLampStatus; ratio: number | null } {
  if (!sufficient || value === null || baseline === null) return { status: 'gray', ratio: null };
  const ratio = ratioOf(direction, value, baseline);
  if (!Number.isFinite(ratio)) return { status: 'red', ratio: null };
  const rounded = Math.round(ratio * 100) / 100;
  if (rollbackEscape) return { status: 'red', ratio: rounded };
  const status: EfficiencyLampStatus = ratio <= 1 ? 'green' : ratio <= EFFICIENCY_YELLOW_RATIO ? 'yellow' : 'red';
  return { status, ratio: rounded };
}

function metric(
  key: EfficiencyHeadlineMetric['key'],
  direction: EfficiencyHeadlineMetric['direction'],
  unit: EfficiencyHeadlineMetric['unit'],
  value: number | null,
  baseline: number | null,
  sampleCount: number,
  baselineSampleCount: number,
  sufficient: boolean,
  rollbackEscape: boolean,
  details: Record<string, number | null>,
): EfficiencyHeadlineMetric {
  const { status, ratio } = statusOf(direction, value, baseline, sufficient, rollbackEscape);
  return { key, value, baseline, unit, direction, ratio, status, sample_count: sampleCount, baseline_sample_count: baselineSampleCount, details };
}

/**
 * Build the four #50 headline health metrics from the shared #42 observability computations.
 * The current window is compared with the immediately preceding window of the same length (30d on Workbench/Efficiency).
 */
export function buildEfficiencyHeadline(
  current: DeliveryObservability,
  baseline: DeliveryObservability,
  window: DeliveryWindow,
  days: number,
  signals: EfficiencySignals,
): CrossRepoEfficiencyHeadline {
  const mergedCurrent = current.funnel.merged_default;
  const mergedBaseline = baseline.funnel.merged_default;
  const sufficient = mergedCurrent >= EFFICIENCY_MIN_MERGED_PRS && mergedBaseline >= EFFICIENCY_MIN_MERGED_PRS;
  const rollbackEscape = signals.rollbackEscape;

  const readyCurrent = current.dwell.ready_to_merge.p50_hours;
  const readyBaseline = baseline.dwell.ready_to_merge.p50_hours;
  const reviewCurrent = current.dwell.ttfr.p50_hours;
  const reviewBaseline = baseline.dwell.ttfr.p50_hours;
  const aiAvailable = current.ai_review.available && baseline.ai_review.available
    && current.ai_review.findings_total > 0 && baseline.ai_review.findings_total > 0;
  const ciAvailable = current.ci_gate.available && baseline.ci_gate.available
    && current.ci_gate.first_pass_rate_pct !== null && baseline.ci_gate.first_pass_rate_pct !== null;

  const metrics: EfficiencyHeadlineMetric[] = [
    metric(
      'ready_to_merge', 'lower_is_better', 'hours',
      readyCurrent, readyBaseline,
      current.dwell.ready_to_merge.samples, baseline.dwell.ready_to_merge.samples,
      sufficient, rollbackEscape,
      { p90_hours: current.dwell.ready_to_merge.p90_hours, baseline_p90_hours: baseline.dwell.ready_to_merge.p90_hours },
    ),
    metric(
      'review_round_trip', 'lower_is_better', 'hours',
      reviewCurrent, reviewBaseline,
      current.dwell.ttfr.samples, baseline.dwell.ttfr.samples,
      sufficient, rollbackEscape,
      {
        round_trip_hours: current.dwell.review_to_approval.p50_hours,
        baseline_round_trip_hours: baseline.dwell.review_to_approval.p50_hours,
        rounds_p95: current.dwell.review_rounds.p95,
        baseline_rounds_p95: baseline.dwell.review_rounds.p95,
      },
    ),
    metric(
      'ai_review_dismissal', 'lower_is_better', 'pct',
      aiAvailable ? current.ai_review.dismissed_rate_pct : null,
      aiAvailable ? baseline.ai_review.dismissed_rate_pct : null,
      aiAvailable ? current.ai_review.findings_total : 0,
      aiAvailable ? baseline.ai_review.findings_total : 0,
      sufficient, rollbackEscape,
      {
        adoption_rate_pct: aiAvailable ? current.ai_review.resolution_rate_pct : null,
        baseline_adoption_rate_pct: aiAvailable ? baseline.ai_review.resolution_rate_pct : null,
        must_fix_resolution_rate_pct: aiAvailable ? current.ai_review.must_fix_resolution_rate_pct : null,
      },
    ),
    metric(
      'ci_first_pass', 'higher_is_better', 'pct',
      ciAvailable ? current.ci_gate.first_pass_rate_pct : null,
      ciAvailable ? baseline.ci_gate.first_pass_rate_pct : null,
      ciAvailable ? current.ci_gate.runs : 0,
      ciAvailable ? baseline.ci_gate.runs : 0,
      sufficient, rollbackEscape,
      {
        rerun_waste_rate_pct: ciAvailable ? current.ci_gate.rerun_waste_rate_pct : null,
        baseline_rerun_waste_rate_pct: ciAvailable ? baseline.ci_gate.rerun_waste_rate_pct : null,
      },
    ),
  ];

  return {
    window: {
      name: window,
      days,
      from: current.window.from,
      to: current.window.to,
      baseline_from: baseline.window.from,
      baseline_to: baseline.window.to,
    },
    merged_current: mergedCurrent,
    merged_baseline: mergedBaseline,
    sufficient,
    rollback_escape: rollbackEscape,
    metrics,
  };
}

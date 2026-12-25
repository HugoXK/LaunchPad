import { PR_METRICS_DEFINITIONS, type MetricDefinition } from './definitions.js';
import { csvCell, round1, round2 } from './math.js';
import { observabilityMetricValue } from './observability.js';
import type { DeliveryObservability } from './types.js';

/**
 * Stage C efficiency review: the deterministic verdict of an efficiency initiative (#42).
 *
 * `buildEfficiencyReview` is pure. It reads both windows through `observabilityMetricValue`, the accessor the
 * dashboards and the Before/After comparison read as well, so an artifact never carries numbers of its own. The
 * clock is injected, and targets are output in field order: the same inputs give the same bytes.
 */

/** Artifact schema of an efficiency review. Pinned by tests and documented in `docs/design/`. */
export const EFFICIENCY_REVIEW_SCHEMA = 'efficiency-review/1';
/**
 * A window that merged fewer PRs than this cannot support a verdict: every target is `insufficient_data`.
 * Proposed default, pending Owner sign-off.
 */
export const EFFICIENCY_REVIEW_MIN_MERGED_PRS = 10;
/** The catalog field that counts the merged PRs of a window. */
export const EFFICIENCY_REVIEW_MERGED_FIELD = 'pr_merged';
/** The baseline window of an initiative spans at least this many days. */
export const EFFICIENCY_REVIEW_MIN_BASELINE_DAYS = 14;
/**
 * A verdict is decided on the unrounded improvement, so reaching the threshold passes. Comparing floats, the check
 * allows this share of the threshold for rounding noise of the arithmetic itself, never for a smaller improvement:
 * the smallest unit an improvement is displayed in is a hundred times larger.
 */
export const EFFICIENCY_REVIEW_VERDICT_TOLERANCE = 1e-9;

/** Whether an unrounded improvement reaches a threshold; equal reaches. */
export function efficiencyImprovementReached(improvement: number, threshold: number): boolean {
  return improvement >= threshold - EFFICIENCY_REVIEW_VERDICT_TOLERANCE * Math.max(1, Math.abs(threshold));
}

const DAY_MS = 86_400_000;
const DIRECTIONS: readonly string[] = ['increase', 'decrease'];
const BASES: readonly string[] = ['absolute', 'relative_pct'];

export type EfficiencyReviewDirection = 'increase' | 'decrease';
export type EfficiencyReviewBasis = 'absolute' | 'relative_pct';
export type EfficiencyReviewVerdict = 'pass' | 'fail' | 'insufficient_data';
/** Why a target has no verdict. */
export type EfficiencyReviewReason =
  | 'window_below_min_merges'
  | 'missing_value'
  | 'metric_samples_below_minimum'
  | 'after_window_not_measured'
  | 'baseline_zero';

/** One registered target: the metric, the movement that counts as an improvement, and the least improvement that passes. */
export interface EfficiencyReviewTarget {
  /** Exact `id` of a comparable entry of `PR_METRICS_DEFINITIONS`. */
  field: string;
  direction: EfficiencyReviewDirection;
  /** `absolute`: `threshold` is in the unit of the metric. `relative_pct`: a percentage of the baseline. */
  basis: EfficiencyReviewBasis;
  /** Least improvement that passes; reaching it exactly passes. Never negative. */
  threshold: number;
}

export interface EfficiencyReviewTargetResult {
  field: string;
  label: string;
  unit: string;
  direction: EfficiencyReviewDirection;
  basis: EfficiencyReviewBasis;
  threshold: number;
  baseline: number | null;
  after: number | null;
  /** `after - baseline`, rounded like the Before/After comparison. */
  absolute_delta: number | null;
  /** `absolute_delta` as a percentage of the baseline. */
  relative_delta_pct: number | null;
  /** The movement towards the target, in the unit of `threshold`, rounded like the Before/After comparison. */
  improvement: number | null;
  /** The same movement at full precision. The verdict is decided on this number, never on the rounded `improvement`. */
  improvement_exact: number | null;
  baseline_samples: number | null;
  after_samples: number | null;
  verdict: EfficiencyReviewVerdict;
  /** Set when the verdict is `insufficient_data`. */
  reason: EfficiencyReviewReason | null;
}

export interface EfficiencyReviewWindow {
  from: string;
  to: string;
  days: number;
  /** Merged PRs of the window, by the catalog field `pr_merged`. */
  merged_prs: number | null;
}

export interface EfficiencyReview {
  schema: string;
  definitions_version: string;
  /** Injected by the caller; the generator never reads the clock. */
  generated_at: string;
  initiative: string;
  owner: string;
  repository_id: string;
  /** `after` is `null` for the artifact of the Baseline step, which has no After window yet. */
  windows: { baseline: EfficiencyReviewWindow; after: EfficiencyReviewWindow | null };
  minimum_merged_prs: number;
  /** `fail` outranks `insufficient_data`, which outranks `pass`: an initiative passes only when every target passes. */
  summary: { pass: number; fail: number; insufficient_data: number; verdict: EfficiencyReviewVerdict };
  /** Sorted by `field`. */
  targets: EfficiencyReviewTargetResult[];
}

export interface EfficiencyReviewOptions {
  initiative: string;
  owner: string;
  repository_id: string;
  generated_at: string;
}

/** An input that the contract does not accept. `param` names the query parameter or the field at fault. */
export class EfficiencyReviewValidationError extends Error {
  readonly param: string;

  constructor(param: string, message: string) {
    super(message);
    this.name = 'EfficiencyReviewValidationError';
    this.param = param;
  }
}

/** A request value as an error message shows it: quoted, and never longer than 60 characters. */
function shown(value: string): string {
  return JSON.stringify(value.length > 60 ? `${value.slice(0, 60)}…` : value);
}

function invalid(param: string, message: string): never {
  throw new EfficiencyReviewValidationError(param, message);
}

/** JSON prints `-0` as `0`, but an artifact built in memory should not depend on the sign of a zero either. */
function zero(value: number): number {
  return value === 0 ? 0 : value;
}

function text(options: EfficiencyReviewOptions, name: 'initiative' | 'owner' | 'repository_id'): string {
  const value = options?.[name];
  if (typeof value !== 'string' || value.trim() === '') invalid(name, `${name} is required`);
  if (value.length > 200) invalid(name, `${name} is longer than 200 characters`);
  return value.trim();
}

function definitionOf(field: string): MetricDefinition {
  const definition = PR_METRICS_DEFINITIONS.find(entry => entry.id === field);
  if (!definition) invalid('target', `unknown metric field: ${shown(field)}`);
  if (!definition.compare) invalid('target', `metric field is not comparable: ${field}`);
  return definition;
}

function validateTargets(targets: readonly EfficiencyReviewTarget[]): EfficiencyReviewTarget[] {
  if (!Array.isArray(targets) || targets.length === 0) invalid('target', 'at least one target is required');
  const seen = new Set<string>();
  return targets.map(target => {
    const field: string = typeof target?.field === 'string' ? target.field : '';
    definitionOf(field);
    if (seen.has(field)) invalid('target', `duplicate metric field: ${field}`);
    seen.add(field);
    if (!DIRECTIONS.includes(target.direction)) invalid('target', `direction of ${field} must be increase or decrease`);
    if (!BASES.includes(target.basis)) invalid('target', `basis of ${field} must be absolute or relative_pct`);
    if (typeof target.threshold !== 'number' || !Number.isFinite(target.threshold) || target.threshold < 0) {
      invalid('target', `threshold of ${field} must be a number of at least 0`);
    }
    return { field, direction: target.direction, basis: target.basis, threshold: target.threshold };
  });
}

/** Parses `field:direction:basis:threshold`, the query form of a target. Anything else is a validation error. */
export function parseEfficiencyReviewTargets(values: readonly string[]): EfficiencyReviewTarget[] {
  return validateTargets(values.map(raw => {
    const [field, direction, basis, threshold, ...rest] = String(raw).split(':');
    const amount = Number(threshold);
    if (!field || rest.length > 0 || !threshold?.trim() || !Number.isFinite(amount)) {
      invalid('target', `a target is written field:direction:basis:threshold: ${shown(String(raw))}`);
    }
    return { field, direction, basis, threshold: amount } as EfficiencyReviewTarget;
  }));
}

function spanMs(window: { from: string; to: string }, param: string): number {
  const from = Date.parse(window.from);
  const to = Date.parse(window.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) invalid(param, 'the window needs a start before its end');
  return to - from;
}

function mergedPrs(obs: DeliveryObservability): number | null {
  return observabilityMetricValue(obs, EFFICIENCY_REVIEW_MERGED_FIELD).value;
}

function reviewWindow(obs: DeliveryObservability): EfficiencyReviewWindow {
  return { from: obs.window.from, to: obs.window.to, days: obs.window.days, merged_prs: mergedPrs(obs) };
}

type Reading = { value: number | null; samples: number | null };

/** Why one window cannot support a target, or `null` when it can. */
function shortcoming(reading: Reading): EfficiencyReviewReason | null {
  if (reading.value === null) return 'missing_value';
  if (reading.samples !== null && reading.samples < EFFICIENCY_REVIEW_MIN_MERGED_PRS) return 'metric_samples_below_minimum';
  return null;
}

function enough(merged: number | null): boolean {
  return merged !== null && merged >= EFFICIENCY_REVIEW_MIN_MERGED_PRS;
}

function judge(target: EfficiencyReviewTarget, baseline: DeliveryObservability, after: DeliveryObservability | null): EfficiencyReviewTargetResult {
  const first = observabilityMetricValue(baseline, target.field);
  const second = after === null ? null : observabilityMetricValue(after, target.field);
  const start = first.value;
  const end = second === null ? null : second.value;
  let improvement: number | null = null;
  let exact: number | null = null;
  let absoluteDelta: number | null = null;
  let relativeDelta: number | null = null;
  if (start !== null && end !== null) {
    absoluteDelta = zero(round2(end - start));
    relativeDelta = start === 0 ? null : zero(round1(((end - start) / Math.abs(start)) * 100));
    const gain = target.direction === 'decrease' ? start - end : end - start;
    exact = target.basis === 'relative_pct' ? (start === 0 ? null : zero((gain / Math.abs(start)) * 100)) : zero(gain);
    improvement = exact === null ? null : target.basis === 'relative_pct' ? round1(exact) : round2(exact);
  }
  const baselineMerged = mergedPrs(baseline);
  const afterMerged = after === null ? null : mergedPrs(after);
  let reason: EfficiencyReviewReason | null = null;
  if (!enough(baselineMerged)) reason = 'window_below_min_merges';
  else if (shortcoming(first) !== null) reason = shortcoming(first);
  else if (second === null) reason = 'after_window_not_measured';
  else if (!enough(afterMerged)) reason = 'window_below_min_merges';
  else if (shortcoming(second) !== null) reason = shortcoming(second);
  else if (target.basis === 'relative_pct' && start === 0) reason = 'baseline_zero';
  return {
    field: target.field,
    label: definitionOf(target.field).label,
    unit: definitionOf(target.field).unit,
    direction: target.direction,
    basis: target.basis,
    threshold: target.threshold,
    baseline: start,
    after: end,
    absolute_delta: absoluteDelta,
    relative_delta_pct: relativeDelta,
    improvement,
    improvement_exact: exact,
    baseline_samples: first.samples,
    after_samples: second === null ? null : second.samples,
    // A target passes only on a measured improvement; anything unmeasured is never an implicit pass.
    verdict: reason !== null ? 'insufficient_data' : exact !== null && efficiencyImprovementReached(exact, target.threshold) ? 'pass' : 'fail',
    reason,
  };
}

/** The registration and the options of an artifact, once they satisfy the contract. */
export interface RegisteredEfficiencyReview {
  targets: EfficiencyReviewTarget[];
  initiative: string;
  owner: string;
  repository_id: string;
}

/**
 * Checks everything the contract can check before a window is measured, so that a caller rejects a bad
 * registration before it reads the database.
 *
 * The baseline window spans at least 14 days. When an After window is given it is as long as the baseline window and
 * starts no earlier than the end of it.
 */
export function validateEfficiencyReviewInput(
  baseline: { from: string; to: string },
  after: { from: string; to: string } | null,
  targets: readonly EfficiencyReviewTarget[],
  options: EfficiencyReviewOptions,
): RegisteredEfficiencyReview {
  const registered = validateTargets(targets);
  const initiative = text(options, 'initiative');
  const owner = text(options, 'owner');
  const repositoryId = text(options, 'repository_id');
  if (typeof options?.generated_at !== 'string' || !Number.isFinite(Date.parse(options.generated_at))) {
    invalid('generated_at', 'generated_at must be an ISO 8601 time');
  }
  const baselineSpan = spanMs(baseline, 'baseline_window');
  if (baselineSpan < EFFICIENCY_REVIEW_MIN_BASELINE_DAYS * DAY_MS) {
    invalid('baseline_window', `the baseline window must span at least ${EFFICIENCY_REVIEW_MIN_BASELINE_DAYS} days`);
  }
  if (after !== null) {
    if (spanMs(after, 'after_window') !== baselineSpan) invalid('after_window', 'the after window must be as long as the baseline window');
    if (Date.parse(after.from) < Date.parse(baseline.to)) invalid('after_window', 'the after window must start at or after the end of the baseline window');
  }
  return { targets: registered, initiative, owner, repository_id: repositoryId };
}

/**
 * Builds the artifact of one initiative from the observability of its windows. The windows satisfy
 * `validateEfficiencyReviewInput`; when an After window is given, both windows come from the same metric definitions.
 *
 * The baseline window spans at least 14 days. When an After window is given it is as long as the baseline window and
 * starts no earlier than the end of it; both windows must come from the same metric definitions.
 */
export function buildEfficiencyReview(
  baseline: DeliveryObservability,
  after: DeliveryObservability | null,
  targets: readonly EfficiencyReviewTarget[],
  options: EfficiencyReviewOptions,
): EfficiencyReview {
  const registered = validateEfficiencyReviewInput(baseline.window, after === null ? null : after.window, targets, options);
  if (after !== null && after.definitions_version !== baseline.definitions_version) {
    invalid('after_window', 'both windows must use the same metric definitions');
  }
  const results = registered.targets.map(target => judge(target, baseline, after))
    .sort((a, b) => (a.field < b.field ? -1 : a.field > b.field ? 1 : 0));
  const count = (verdict: EfficiencyReviewVerdict): number => results.filter(result => result.verdict === verdict).length;
  const failed = count('fail');
  const insufficient = count('insufficient_data');
  return {
    schema: EFFICIENCY_REVIEW_SCHEMA,
    definitions_version: baseline.definitions_version,
    generated_at: options.generated_at,
    initiative: registered.initiative,
    owner: registered.owner,
    repository_id: registered.repository_id,
    windows: { baseline: reviewWindow(baseline), after: after === null ? null : reviewWindow(after) },
    minimum_merged_prs: EFFICIENCY_REVIEW_MIN_MERGED_PRS,
    summary: {
      pass: count('pass'),
      fail: failed,
      insufficient_data: insufficient,
      verdict: failed > 0 ? 'fail' : insufficient > 0 ? 'insufficient_data' : 'pass',
    },
    targets: results,
  };
}

/** The artifact as it is attached to the tracking issue: pretty-printed, stable key order, trailing newline. */
export function serializeEfficiencyReview(review: EfficiencyReview): string {
  return `${JSON.stringify(review, null, 2)}\n`;
}

const CSV_COLUMNS = [
  'schema', 'initiative', 'owner', 'repository_id', 'definitions_version', 'generated_at',
  'baseline_from', 'baseline_to', 'baseline_merged_prs', 'after_from', 'after_to', 'after_merged_prs', 'minimum_merged_prs',
  'field', 'label', 'direction', 'basis', 'threshold', 'baseline', 'after',
  'absolute_delta', 'relative_delta_pct', 'improvement', 'improvement_exact', 'baseline_samples', 'after_samples', 'verdict', 'reason',
] as const;

/** One row per target; every row carries the identity of the artifact. Lines end with CRLF. */
export function efficiencyReviewCsv(review: EfficiencyReview): string {
  const { baseline, after } = review.windows;
  const head = [
    review.schema, review.initiative, review.owner, review.repository_id, review.definitions_version, review.generated_at,
    baseline.from, baseline.to, baseline.merged_prs, after?.from ?? null, after?.to ?? null, after?.merged_prs ?? null, review.minimum_merged_prs,
  ];
  const lines = [CSV_COLUMNS.map(csvCell).join(',')];
  for (const target of review.targets) {
    lines.push([
      ...head,
      target.field, target.label, target.direction, target.basis, target.threshold, target.baseline, target.after,
      target.absolute_delta, target.relative_delta_pct, target.improvement, target.improvement_exact, target.baseline_samples, target.after_samples,
      target.verdict, target.reason,
    ].map(csvCell).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

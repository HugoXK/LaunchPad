import type { Row, Store } from '../../storage/database.js';
import type { Json } from '../../core/security.js';
import type { EvalScoreLayer } from '../scoring.js';
import type { EvalSplit } from '../storage.js';
import type {
  ReplayKind,
  ReplayLatencySummary,
  ReplayMetrics,
  ReplayResultDetail,
  ReplayResultStatus,
  ReplayResultSummary,
  ReplayRiskMetrics,
  ReplayRunStatus,
  ReplayRunSummary,
  ReplaySkipReason,
  ReplaySplitMetrics,
  ReplayTarget,
  ReplayTaskSource,
  ReplayUsageState,
  ReplayUsageSummary,
  ReplayUsageTotals,
  ReplayVerdict,
} from './types.js';
import { REPLAY_TARGET_VERSIONS } from './types.js';

const optionalText = (value: unknown): string | null => value === null || value === undefined ? null : String(value);
const optionalNumber = (value: unknown): number | null => value === null || value === undefined ? null : Number(value);

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === 'string') {
    if (!value) return new Date(0).toISOString();
    if (/^\d{4}-\d{2}-\d{2}/.test(value)) return new Date(value).toISOString();
    return value;
  }
  return new Date(0).toISOString();
}

function parseStoredJson(value: unknown): Json {
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Json : {};
  } catch {
    return {};
  }
}

function parseStoredLayers(value: unknown): EvalScoreLayer[] | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed as EvalScoreLayer[] : null;
  } catch {
    return null;
  }
}

export function toReplayRunSummary(row: Row): ReplayRunSummary {
  const target = String(row.target) as ReplayTarget;
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    set_id: String(row.set_id),
    model_id: String(row.model_id),
    model_name: String(row.model_name),
    target,
    target_version: optionalText(row.target_version) ?? REPLAY_TARGET_VERSIONS[target] ?? 'ai_review.v1',
    split: row.split === null || row.split === undefined ? null : String(row.split) as EvalSplit,
    status: String(row.status) as ReplayRunStatus,
    tasks_total: Number(row.tasks_total ?? 0),
    tasks_succeeded: Number(row.tasks_succeeded ?? 0),
    tasks_failed: Number(row.tasks_failed ?? 0),
    tasks_skipped: Number(row.tasks_skipped ?? 0),
    tasks_stale: Number(row.tasks_stale ?? 0),
    tasks_ineligible: Number(row.tasks_ineligible ?? 0),
    tasks_truncated: Number(row.tasks_truncated ?? 0),
    error: optionalText(row.error),
    created_at: iso(row.created_at),
    created_by: optionalText(row.created_by),
    started_at: optionalText(row.started_at === null || row.started_at === undefined ? null : iso(row.started_at)),
    finished_at: optionalText(row.finished_at === null || row.finished_at === undefined ? null : iso(row.finished_at)),
  };
}

/** Result summary: never carries `expected` or the raw `observed` payload. */
export function toReplayResultSummary(row: Row): ReplayResultSummary {
  const target = String(row.target) as ReplayTarget;
  return {
    id: String(row.id),
    run_id: String(row.run_id),
    task_id: String(row.task_id),
    snapshot_id: optionalText(row.snapshot_id),
    snapshot_fingerprint: optionalText(row.snapshot_fingerprint),
    task_source: String(row.task_source) as ReplayTaskSource,
    kind: String(row.kind) as ReplayKind,
    split: String(row.split) as EvalSplit,
    target,
    target_version: optionalText(row.target_version) ?? REPLAY_TARGET_VERSIONS[target] ?? 'ai_review.v1',
    status: String(row.status) as ReplayResultStatus,
    eligible: row.eligible === true || Number(row.eligible) === 1,
    skip_reason: optionalText(row.skip_reason) as ReplaySkipReason | null,
    truncated: row.truncated === true || Number(row.truncated) === 1,
    out_of_scope: row.out_of_scope === true || Number(row.out_of_scope) === 1,
    verdict: optionalText(row.verdict) as ReplayVerdict | null,
    passed: row.passed === null || row.passed === undefined ? null : Number(row.passed) === 1,
    score: optionalNumber(row.score),
    layers: parseStoredLayers(row.layers),
    error: optionalText(row.error),
    started_at: iso(row.started_at),
    finished_at: optionalText(row.finished_at === null || row.finished_at === undefined ? null : iso(row.finished_at)),
  };
}

/** The one read that returns a result's raw `observed` payload. */
export function toReplayResultDetail(row: Row): ReplayResultDetail {
  return { ...toReplayResultSummary(row), observed: parseStoredJson(row.observed) };
}

export function toReplayUsageSummary(row: Row): ReplayUsageSummary {
  return {
    id: String(row.id),
    run_id: String(row.run_id),
    task_id: optionalText(row.task_id),
    model_id: String(row.model_id),
    model_name: String(row.model_name),
    request_id: String(row.request_id),
    requested_at: iso(row.requested_at),
    duration_ms: optionalNumber(row.duration_ms),
    http_status: optionalNumber(row.http_status),
    state: String(row.state) as ReplayUsageState,
    input_tokens: optionalNumber(row.input_tokens),
    output_tokens: optionalNumber(row.output_tokens),
    cached_input_tokens: optionalNumber(row.cached_input_tokens),
    currency: optionalText(row.currency),
    cost: optionalNumber(row.cost),
    error: optionalText(row.error),
  };
}

/** Nearest-rank percentiles over the metered call durations; null when there are no samples. */
export function replayLatencyPercentiles(durations: Array<number | null | undefined>): ReplayLatencySummary {
  const samples = durations.filter((value): value is number => typeof value === 'number' && Number.isFinite(value)).sort((a, b) => a - b);
  if (!samples.length) return { samples: 0, p50_ms: null, p95_ms: null };
  const pick = (q: number) => samples[Math.min(samples.length - 1, Math.max(0, Math.ceil(q * samples.length) - 1))]!;
  return { samples: samples.length, p50_ms: pick(0.5), p95_ms: pick(0.95) };
}

const sumOrNull = (values: Array<number | null>, present: boolean): number | null =>
  present ? values.reduce<number>((sum, value) => sum + (value ?? 0), 0) : null;

/** Aggregates the run-private usage rows; production `model_requests` is never read or written here. */
export function summarizeReplayUsage(rows: ReplayUsageSummary[]): ReplayUsageTotals {
  const calls = rows.length;
  const states = (state: ReplayUsageState) => rows.filter(row => row.state === state).length;
  const received = states('received');
  const costs = new Map<string, number>();
  for (const row of rows) {
    if (row.cost === null || !row.currency) continue;
    costs.set(row.currency, (costs.get(row.currency) ?? 0) + row.cost);
  }
  const hasInput = rows.some(row => row.input_tokens !== null);
  const hasOutput = rows.some(row => row.output_tokens !== null);
  const hasCached = rows.some(row => row.cached_input_tokens !== null);
  return {
    calls,
    received,
    failed: states('failed'),
    timeout: states('timeout'),
    cancelled: states('cancelled'),
    input_tokens: sumOrNull(rows.map(row => row.input_tokens), hasInput),
    output_tokens: sumOrNull(rows.map(row => row.output_tokens), hasOutput),
    cached_input_tokens: sumOrNull(rows.map(row => row.cached_input_tokens), hasCached),
    calls_without_usage: rows.filter(row => row.input_tokens === null).length,
    unpriced_requests: rows.filter(row => row.state === 'received' && row.cost === null).length,
    failure_rate: calls > 0 ? (calls - received) / calls : null,
    latency_ms: replayLatencyPercentiles(rows.map(row => row.duration_ms)),
    costs: [...costs.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount })),
  };
}

const emptySplit = (): ReplaySplitMetrics => ({
  recall: { numerator: 0, denominator: 0, rate: null },
  false_block_rate: { numerator: 0, denominator: 0, rate: null },
  coverage: {
    total: 0, eligible: 0, succeeded: 0, failed: 0, skipped: 0, evaluated: 0, truncated: 0,
    stale_pr: 0, ineligible: 0, no_contract: 0, out_of_scope: 0,
    evaluated_rate: null, truncated_rate: null, failure_rate: null,
  },
});

type MetricResult = Pick<ReplayResultSummary, 'split' | 'kind' | 'status' | 'eligible' | 'truncated' | 'skip_reason' | 'verdict'> &
  Partial<Pick<ReplayResultSummary, 'out_of_scope'>>;

function accumulate(target: ReplaySplitMetrics, result: MetricResult): void {
  const coverage = target.coverage;
  coverage.total++;
  if (result.eligible) coverage.eligible++;
  if (result.status === 'scored') coverage.succeeded++;
  else if (result.status === 'failed') coverage.failed++;
  else coverage.skipped++;
  if (result.truncated) coverage.truncated++;
  if (result.skip_reason === 'stale_pr') coverage.stale_pr++;
  if (result.skip_reason === 'ineligible') coverage.ineligible++;
  if (result.skip_reason === 'no_contract') coverage.no_contract++;
  if (result.out_of_scope) coverage.out_of_scope++;
  // Main metrics only count eligible, succeeded tasks whose snapshot was not truncated.
  if (!result.eligible || result.out_of_scope || result.status !== 'scored' || result.truncated) return;
  coverage.evaluated++;
  if (result.kind === 'fault') {
    target.recall.denominator++;
    if (result.verdict === 'must_fix') target.recall.numerator++;
  } else {
    target.false_block_rate.denominator++;
    if (result.verdict === 'must_fix') target.false_block_rate.numerator++;
  }
}

function finish(target: ReplaySplitMetrics): void {
  const finalizeRate = (metric: ReplaySplitMetrics['recall']) => {
    metric.rate = metric.denominator > 0 ? metric.numerator / metric.denominator : null;
  };
  finalizeRate(target.recall);
  finalizeRate(target.false_block_rate);
  const { coverage } = target;
  coverage.evaluated_rate = coverage.total > 0 ? coverage.evaluated / coverage.total : null;
  coverage.truncated_rate = coverage.total > 0 ? coverage.truncated / coverage.total : null;
  coverage.failure_rate = coverage.total > 0 ? coverage.failed / coverage.total : null;
}

/**
 * Per-split replay metrics. `recall` is exactly the fault tasks with a `must_fix` verdict over
 * eligible, succeeded, non-truncated fault tasks; `false_block_rate` is safe-control tasks with
 * `must_fix` over eligible, succeeded, non-truncated safe controls. Coverage keeps independent
 * counts for stale, ineligible, truncated, failed and skipped tasks so truncation never silently
 * changes the primary denominator.
 */
export function buildReplayMetrics(results: MetricResult[]): ReplayMetrics {
  const splits: Record<EvalSplit, ReplaySplitMetrics> = { train: emptySplit(), validation: emptySplit(), test: emptySplit() };
  const overall = emptySplit();
  for (const result of results) {
    const bucket = splits[result.split];
    if (bucket) accumulate(bucket, result);
    accumulate(overall, result);
  }
  finish(splits.train);
  finish(splits.validation);
  finish(splits.test);
  finish(overall);
  return { primary_split: 'test', train: splits.train, validation: splits.validation, test: splits.test, overall };
}

export interface ReplayRiskMetricEntry {
  split: EvalSplit;
  kind: ReplayKind;
  status: ReplayResultStatus;
  eligible: boolean;
  truncated: boolean;
  out_of_scope: boolean;
  /** Ground-truth risk type labels mapped from the task's private expected payload. */
  scope_tags: string[];
  /** Risk types the classifier actually reported in its observed output. */
  output_risk_types: string[];
}

const emptyRiskBucket = (): Record<string, { recall: { numerator: number; denominator: number }; false_block_rate: { numerator: number; denominator: number } }> => ({});

/**
 * Per-risk-type classifier metrics: only tasks whose ground truth maps to a risk type enter that
 * risk type's denominator; tasks without mappable labels stay in the overall fault/safe metrics
 * but are absent from every per-risk bucket. Same denominator rule: eligible && scored && !truncated.
 */
export function buildReplayRiskMetrics(entries: ReplayRiskMetricEntry[]): ReplayRiskMetrics {
  const splits: Record<EvalSplit, ReturnType<typeof emptyRiskBucket>> = {
    train: emptyRiskBucket(), validation: emptyRiskBucket(), test: emptyRiskBucket(),
  };
  const overall = emptyRiskBucket();
  const accumulate = (bucket: ReturnType<typeof emptyRiskBucket>, entry: ReplayRiskMetricEntry) => {
    for (const tag of [...new Set(entry.scope_tags)]) {
      if (!tag) continue;
      let metric = bucket[tag];
      if (!metric) metric = bucket[tag] = { recall: { numerator: 0, denominator: 0 }, false_block_rate: { numerator: 0, denominator: 0 } };
      const target = entry.kind === 'fault' ? metric.recall : metric.false_block_rate;
      target.denominator++;
      if (entry.output_risk_types.includes(tag)) target.numerator++;
    }
  };
  for (const entry of entries) {
    if (!entry.eligible || entry.out_of_scope || entry.status !== 'scored' || entry.truncated) continue;
    const split = splits[entry.split];
    if (split) accumulate(split, entry);
    accumulate(overall, entry);
  }
  const finalize = (bucket: ReturnType<typeof emptyRiskBucket>): Record<string, { recall: { numerator: number; denominator: number; rate: number | null }; false_block_rate: { numerator: number; denominator: number; rate: number | null } }> => {
    const out: Record<string, { recall: { numerator: number; denominator: number; rate: number | null }; false_block_rate: { numerator: number; denominator: number; rate: number | null } }> = {};
    for (const key of Object.keys(bucket).sort()) {
      const metric = bucket[key]!;
      out[key] = {
        recall: { ...metric.recall, rate: metric.recall.denominator > 0 ? metric.recall.numerator / metric.recall.denominator : null },
        false_block_rate: { ...metric.false_block_rate, rate: metric.false_block_rate.denominator > 0 ? metric.false_block_rate.numerator / metric.false_block_rate.denominator : null },
      };
    }
    return out;
  };
  return {
    primary_split: 'test',
    train: finalize(splits.train),
    validation: finalize(splits.validation),
    test: finalize(splits.test),
    overall: finalize(overall),
  };
}

export async function replayRoster(store: Store, setId: string, split: EvalSplit | null): Promise<Row[]> {
  const rows = split === null
    ? await store.pg.sql`SELECT id, split, source FROM eval_tasks
        WHERE set_id=${setId} AND status='active' AND source IN ('outcome','outcome_escape')
        ORDER BY created_at, id`
    : await store.pg.sql`SELECT id, split, source FROM eval_tasks
        WHERE set_id=${setId} AND status='active' AND source IN ('outcome','outcome_escape') AND split=${split}
        ORDER BY created_at, id`;
  return rows as Row[];
}

export async function replayRosterCount(store: Store, setId: string, split: EvalSplit | null): Promise<number> {
  const rows = split === null
    ? await store.pg.sql`SELECT count(*)::integer AS n FROM eval_tasks
        WHERE set_id=${setId} AND status='active' AND source IN ('outcome','outcome_escape')`
    : await store.pg.sql`SELECT count(*)::integer AS n FROM eval_tasks
        WHERE set_id=${setId} AND status='active' AND source IN ('outcome','outcome_escape') AND split=${split}`;
  return Number(rows[0]?.n ?? 0);
}

/**
 * A start request executes its run inside one HTTP request; a run left `running` by a crash or
 * stop is failed closed at store initialization, never resurrected.
 */
export async function failInterruptedEvalReplayRuns(store: Store): Promise<void> {
  await store.pg.sql`UPDATE eval_replay_runs SET status='failed', error='eval_replay_run_interrupted', finished_at=now()
    WHERE status='running' AND finished_at IS NULL`;
}

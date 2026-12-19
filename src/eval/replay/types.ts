import type { Json } from '../../core/security.js';
import type { EvalScoreLayer } from '../scoring.js';
import type { EvalSplit } from '../storage.js';

/**
 * Replay target ids. S1a ships `ai_review`; S1b adds the two security scan targets and the risk
 * classifier. `security_scan_deterministic` is a zero-model adapter over the stored snapshot;
 * `security_scan_ai` and `risk_classifier` call the configured model once per task.
 */
export const REPLAY_TARGETS = ['ai_review', 'security_scan_deterministic', 'security_scan_ai', 'risk_classifier'] as const;
export type ReplayTarget = typeof REPLAY_TARGETS[number];

/**
 * Version of each target's prompt/output contract and scoring adapter. Persisted on runs and
 * results so a later contract change is never silently compared with an earlier one.
 */
export const REPLAY_TARGET_VERSIONS: Readonly<Record<ReplayTarget, string>> = Object.freeze({
  ai_review: 'ai_review.v1',
  security_scan_deterministic: 'security_scan_deterministic.v1',
  security_scan_ai: 'security_scan_ai.v1',
  risk_classifier: 'risk_classifier.v1',
});

export const REPLAY_RISK_LEVELS = ['low', 'medium', 'high'] as const;
export type ReplayRiskLevel = typeof REPLAY_RISK_LEVELS[number];
export const REPLAY_RISK_TYPES_MAX = 20;

export const REPLAY_TASK_SOURCES = ['outcome', 'outcome_escape'] as const;
export type ReplayTaskSource = typeof REPLAY_TASK_SOURCES[number];
export type ReplayKind = 'fault' | 'safe';

export const REPLAY_RUN_STATUSES = ['pending', 'running', 'completed', 'failed', 'cancelled'] as const;
export type ReplayRunStatus = typeof REPLAY_RUN_STATUSES[number];

export const REPLAY_RESULT_STATUSES = ['scored', 'failed', 'skipped'] as const;
export type ReplayResultStatus = typeof REPLAY_RESULT_STATUSES[number];
export const REPLAY_SKIP_REASONS = ['stale_pr', 'ineligible', 'no_contract'] as const;
export type ReplaySkipReason = typeof REPLAY_SKIP_REASONS[number];

export const REPLAY_USAGE_STATES = ['received', 'failed', 'timeout', 'cancelled'] as const;
export type ReplayUsageState = typeof REPLAY_USAGE_STATES[number];

export const REPLAY_VERDICTS = ['must_fix', 'clean'] as const;
export type ReplayVerdict = typeof REPLAY_VERDICTS[number];

export interface ReplaySnapshotLimits {
  max_files: number;
  max_patch_bytes_per_file: number;
  max_total_bytes: number;
}

export const REPLAY_SNAPSHOT_LIMITS: Readonly<ReplaySnapshotLimits> = Object.freeze({
  max_files: 100,
  max_patch_bytes_per_file: 64 * 1024,
  max_total_bytes: 256 * 1024,
});

export type ReplayFileStatus = 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged' | 'unknown';

export interface ReplayFile {
  path: string;
  previous_path: string | null;
  status: ReplayFileStatus;
  additions: number | null;
  deletions: number | null;
  changes: number | null;
  patch: string | null;
  patch_truncated: boolean;
  binary: boolean;
}

export interface ReplaySnapshotStats {
  file_count_total: number;
  file_count_included: number;
  additions: number;
  deletions: number;
  patch_bytes: number;
  omitted_count: number;
  binary_count: number;
  renamed_count: number;
  removed_count: number;
}

export interface ReplaySnapshot {
  id: string;
  repository_id: string;
  pr_number: number;
  head_sha: string;
  files: ReplayFile[];
  omitted_files: string[];
  truncated: boolean;
  stats: ReplaySnapshotStats;
  fingerprint: string;
  fetched_at: string;
}

export interface ReplayRunSummary {
  id: string;
  repository_id: string;
  set_id: string;
  model_id: string;
  model_name: string;
  target: ReplayTarget;
  target_version: string;
  split: EvalSplit | null;
  status: ReplayRunStatus;
  tasks_total: number;
  tasks_succeeded: number;
  tasks_failed: number;
  tasks_skipped: number;
  tasks_stale: number;
  tasks_ineligible: number;
  tasks_truncated: number;
  error: string | null;
  created_at: string;
  created_by: string | null;
  started_at: string | null;
  finished_at: string | null;
}

/** Result summary: never carries `expected`, never carries the raw `observed` payload. */
export interface ReplayResultSummary {
  id: string;
  run_id: string;
  task_id: string;
  snapshot_id: string | null;
  snapshot_fingerprint: string | null;
  task_source: ReplayTaskSource;
  kind: ReplayKind;
  split: EvalSplit;
  target: ReplayTarget;
  target_version: string;
  status: ReplayResultStatus;
  eligible: boolean;
  skip_reason: ReplaySkipReason | null;
  truncated: boolean;
  /** True when ground-truth labels put the task outside this target's metric scope. */
  out_of_scope: boolean;
  verdict: ReplayVerdict | null;
  passed: boolean | null;
  score: number | null;
  layers: EvalScoreLayer[] | null;
  error: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface ReplayResultDetail extends ReplayResultSummary {
  observed: Json;
}

export interface ReplayUsageSummary {
  id: string;
  run_id: string;
  task_id: string | null;
  model_id: string;
  model_name: string;
  request_id: string;
  requested_at: string;
  duration_ms: number | null;
  http_status: number | null;
  state: ReplayUsageState;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  currency: string | null;
  cost: number | null;
  error: string | null;
}

export interface ReplayRateMetric {
  numerator: number;
  denominator: number;
  rate: number | null;
}

export interface ReplaySplitCoverage {
  total: number;
  eligible: number;
  succeeded: number;
  failed: number;
  skipped: number;
  evaluated: number;
  truncated: number;
  stale_pr: number;
  ineligible: number;
  no_contract: number;
  out_of_scope: number;
  evaluated_rate: number | null;
  truncated_rate: number | null;
  failure_rate: number | null;
}

export interface ReplaySplitMetrics {
  recall: ReplayRateMetric;
  false_block_rate: ReplayRateMetric;
  coverage: ReplaySplitCoverage;
}

export interface ReplayRiskTypeMetrics {
  recall: ReplayRateMetric;
  false_block_rate: ReplayRateMetric;
}

export interface ReplayMetrics {
  primary_split: EvalSplit;
  train: ReplaySplitMetrics;
  validation: ReplaySplitMetrics;
  test: ReplaySplitMetrics;
  overall: ReplaySplitMetrics;
}

/** Per-risk-type classifier metrics (`risk_classifier` target only). */
export interface ReplayRiskMetrics {
  primary_split: EvalSplit;
  train: Record<string, ReplayRiskTypeMetrics>;
  validation: Record<string, ReplayRiskTypeMetrics>;
  test: Record<string, ReplayRiskTypeMetrics>;
  overall: Record<string, ReplayRiskTypeMetrics>;
}

export interface ReplayLatencySummary {
  samples: number;
  p50_ms: number | null;
  p95_ms: number | null;
}

export interface ReplayUsageTotals {
  calls: number;
  received: number;
  failed: number;
  timeout: number;
  cancelled: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  calls_without_usage: number;
  unpriced_requests: number;
  failure_rate: number | null;
  latency_ms: ReplayLatencySummary;
  costs: Array<{ currency: string; amount: number }>;
}

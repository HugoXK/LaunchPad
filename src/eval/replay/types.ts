import type { Json } from '../../core/security.js';
import type { EvalScoreLayer } from '../scoring.js';
import type { EvalSplit } from '../storage.js';

/** Replay target ids. S1a ships `ai_review` only; the column stays open for later targets. */
export const REPLAY_TARGETS = ['ai_review'] as const;
export type ReplayTarget = typeof REPLAY_TARGETS[number];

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
  status: ReplayResultStatus;
  eligible: boolean;
  skip_reason: ReplaySkipReason | null;
  truncated: boolean;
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
  evaluated_rate: number | null;
  truncated_rate: number | null;
  failure_rate: number | null;
}

export interface ReplaySplitMetrics {
  recall: ReplayRateMetric;
  false_block_rate: ReplayRateMetric;
  coverage: ReplaySplitCoverage;
}

export interface ReplayMetrics {
  primary_split: EvalSplit;
  train: ReplaySplitMetrics;
  validation: ReplaySplitMetrics;
  test: ReplaySplitMetrics;
  overall: ReplaySplitMetrics;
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

/**
 * Advisory approval gate (#46).
 *
 * The gate evaluates the project's saved approval policy for one pull request head and publishes the result as the
 * `launchpad/approval-gate` Check Run. In every policy mode the check only reports: it never blocks a merge and never
 * enqueues one. Its conclusion is always `success` or `neutral`, so it cannot fail a required check.
 */
import type { ApprovalEvaluationResult, ApprovalFloorHit, ApprovalMode, ApprovalSignalId } from '../types.js';

export const APPROVAL_GATE_CHECK_NAME = 'launchpad/approval-gate';

/** The webhook events that start an evaluation. Every one is bound to a pull request head SHA. */
export const GATE_TRIGGER_SOURCES = ['pr_opened', 'pr_synchronize', 'review_changed', 'checks_completed'] as const;
export type GateTriggerSource = (typeof GATE_TRIGGER_SOURCES)[number];

/**
 * Why the semantic classifier gave no usable answer. The evaluator then fails closed onto the platform floor, so a
 * classifier failure is still a completed evaluation and never counts as an approval.
 */
export const GATE_CLASSIFIER_ERROR_CATEGORIES = [
  'model_not_configured',
  'timeout',
  'failed',
  'invalid_output',
  'unknown_risk_type',
] as const;
export type GateClassifierErrorCategory = (typeof GATE_CLASSIFIER_ERROR_CATEGORIES)[number];

/** Why a whole evaluation produced no result. Only the category is kept and shown, never the raw error text. */
export const GATE_ERROR_CATEGORIES = ['github_api', 'check_run_write', 'policy_unreadable', 'storage', 'internal'] as const;
export type GateErrorCategory = (typeof GATE_ERROR_CATEGORIES)[number];

/** `no_source`: no check feeds this signal yet. Adding a source is a registry change, not a policy change. */
export type GateSignalState = 'satisfied' | 'failed' | 'pending' | 'absent' | 'no_source';

export interface GateSignalView {
  signal: ApprovalSignalId;
  /** The check name the signal is read from; null when the signal reads every check on the head or has no source. */
  check_name: string | null;
  state: GateSignalState;
}

export type GateOutcome = 'satisfied' | 'pending' | 'evaluation_failed';

export interface GateFloorHitRecord {
  risk_type_id: string;
  codes: string[];
  /** Repository-relative paths only. */
  files: string[];
}

/** The structured row of `approval_gate_evaluations`: enums, counts and identifiers only. */
export interface ApprovalGateEvaluationRecord {
  head_sha: string;
  pr_number: number;
  policy_revision: number;
  policy_definitions_version: string;
  mode: ApprovalMode | null;
  trigger_source: GateTriggerSource;
  outcome: GateOutcome;
  conclusion: 'success' | 'neutral';
  required_approvals: number;
  qualifying_approvals: number;
  missing_approvals: number;
  would_auto_enqueue: boolean;
  platform_floor_triggered: boolean;
  platform_floor_hits: GateFloorHitRecord[];
  matched_risk_types: { id: string; source: 'policy' | 'platform' }[];
  signals: GateSignalView[];
  missing_signals: string[];
  classifier_error_category: GateClassifierErrorCategory | null;
  error_category: GateErrorCategory | null;
  check_run_id: number | null;
  evaluated_at: string;
}

export interface GateEvaluationSuccess {
  ok: true;
  trigger: GateTriggerSource;
  policy_revision: number;
  evaluation: ApprovalEvaluationResult;
  signals: GateSignalView[];
  classifier_error_category: GateClassifierErrorCategory | null;
  record: ApprovalGateEvaluationRecord;
}

export interface GateEvaluationFailure {
  ok: false;
  trigger: GateTriggerSource;
  error_category: GateErrorCategory;
  /** Known when the policy itself could be read; null otherwise. */
  policy_revision: number | null;
  mode: ApprovalMode | null;
  record: ApprovalGateEvaluationRecord | null;
}

export type GateEvaluation = GateEvaluationSuccess | GateEvaluationFailure;

export type GateSkipReason = 'repository_missing' | 'policy_not_saved' | 'pull_request_missing' | 'stale_head' | 'pull_request_closed';

export interface GateCheckRunView {
  conclusion: 'success' | 'neutral';
  title: string;
  summary: string;
}

export const toFloorHitRecords = (hits: ApprovalFloorHit[]): GateFloorHitRecord[] => hits
  .map(hit => ({ risk_type_id: hit.risk_type_id, codes: [...hit.codes].sort(), files: [...hit.files].sort() }));

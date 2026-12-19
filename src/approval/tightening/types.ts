import type { ApprovalSignalId } from '../types.js';

/** Initial values adopted by the Owner decision 2026-12-19 06:34Z for #48 S2; they are adjustable placeholders. */
export const APPROVAL_TIGHTENING_DEFAULTS = {
  windowDays: 14,
  baselineDays: 56,
  minMergedPrs: 10,
  rateMultiplier: 2,
  rateFloor: 0.05,
  minEscapeEvents: 2,
  nightlyConsecutiveRed: 2,
  escapeHorizonDays: 30,
  shadowMinDays: 14,
  shadowMinMatchedPrs: 10,
  maxOverrideRate: 0.05,
} as const;

export const TIGHTENING_REQUIRED_SIGNALS: readonly ApprovalSignalId[] = ['ai_review_clean', 'security_clean'];
export const ESCAPE_OUTCOME_KINDS = ['revert', 'fix_forward', 'incident_issue', 'nightly_regression'] as const;
export type EscapeOutcomeKind = (typeof ESCAPE_OUTCOME_KINDS)[number];
export const ESCAPE_CONFIRM_CONFIDENCES = ['deterministic', 'manual_confirmed'] as const;
export const CONFIRMED_ESCAPE_CONFIDENCES: readonly string[] = [...ESCAPE_CONFIRM_CONFIDENCES];

export type TighteningMode = 'shadow' | 'enforced';
export type TighteningAction = 'none' | 'tightened' | 'manual_merge';
export type TighteningEventKind = 'tightened' | 'promoted' | 'overridden';
export type EscapeCandidateStatus = 'pending' | 'confirmed' | 'dismissed';

export interface TighteningOverlay {
  /** Floor for the risk type's required human approvals (one-step ladder, cap 2). */
  min_required_approvals: number;
  /** Signals this overlay adds/keeps required on top of the project's base risk type. */
  required_signals: ApprovalSignalId[];
  /** When true, auto-enqueue is disabled for this risk type (manual merge only). */
  manual_merge: boolean;
}

export interface TighteningTriggerInfo {
  triggered: boolean;
  reasons: string[];
  window_rate: number | null;
  baseline_rate: number | null;
  threshold_rate: number | null;
  window_merged: number;
  baseline_merged: number;
  window_escapes: number;
  baseline_escapes: number;
  nightly_consecutive_failures: number;
}

export interface TighteningStateRow {
  repository_id: string;
  risk_type_id: string;
  mode: TighteningMode;
  shadow_since: string;
  overlay: TighteningOverlay | null;
  matched_prs: number;
  false_tightening_events: number;
  override_events: number;
  promoted_at: string | null;
  promoted_by: string | null;
  last_evaluated_at: string | null;
  last_trigger: TighteningTriggerInfo | null;
  created_at: string;
  updated_at: string;
}

export interface TighteningObservation {
  id: number;
  repository_id: string;
  risk_type_id: string;
  observed_at: string;
  window_start: string;
  window_end: string;
  baseline_start: string;
  baseline_end: string;
  window_merged: number;
  baseline_merged: number;
  window_escapes: number;
  baseline_escapes: number;
  window_rate: number | null;
  baseline_rate: number | null;
  nightly_consecutive_failures: number;
  triggered: boolean;
  trigger_reasons: string[];
  action: TighteningAction;
  details: Record<string, unknown>;
}

export interface EscapeAttribution {
  outcome_kind: string;
  confidence: string;
  evidence_type: string;
  evidence_ref: string;
  detected_at: string;
}

export interface EscapeCandidateView {
  id: string;
  repository_id: string;
  pr_number: number;
  title: string;
  merged_at: string | null;
  outcome_kinds: string[];
  attributions: EscapeAttribution[];
  status: EscapeCandidateStatus;
  resolved_by: string | null;
  resolved_at: string | null;
  reason: string;
  eval_set_id: string | null;
  eval_task_id: string | null;
  detected_at: string;
}

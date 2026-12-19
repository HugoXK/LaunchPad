import type { Row, Store } from '../../storage/database.js';
import { readApprovalPolicy, type StoredApprovalPolicy } from '../storage.js';
import { applyTighteningOverlays, type TighteningOverlay } from './policy.js';
import type { ApprovalPolicyDocument, ApprovalSignalId } from '../types.js';
import type {
  EscapeAttribution,
  EscapeCandidateStatus,
  EscapeCandidateView,
  TighteningMode,
  TighteningObservation,
  TighteningStateRow,
  TighteningTriggerInfo,
} from './types.js';

function iso(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function jsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

export function jsonArray(value: unknown): unknown[] {
  const parsed = jsonValue(value);
  return Array.isArray(parsed) ? parsed : [];
}

export function parseOverlay(value: unknown): TighteningOverlay | null {
  const raw = jsonValue(value) as Record<string, unknown> | null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const approvals = Number(raw.min_required_approvals);
  if (!Number.isFinite(approvals)) return null;
  const signals = Array.isArray(raw.required_signals)
    ? raw.required_signals.filter((signal): signal is ApprovalSignalId =>
      typeof signal === 'string' && ['ci_green', 'unit_green', 'e2e_green', 'review_clean', 'security_clean', 'ai_review_clean'].includes(signal))
    : [];
  return {
    min_required_approvals: Math.max(0, Math.min(2, Math.trunc(approvals))),
    required_signals: [...new Set(signals)],
    manual_merge: raw.manual_merge === true,
  };
}

function parseTrigger(value: unknown): TighteningTriggerInfo | null {
  const raw = jsonValue(value) as Record<string, unknown> | null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as unknown as TighteningTriggerInfo;
}

function mapState(row: Row): TighteningStateRow {
  return {
    repository_id: String(row.repository_id),
    risk_type_id: String(row.risk_type_id),
    mode: (row.mode === 'enforced' ? 'enforced' : 'shadow') as TighteningMode,
    shadow_since: iso(row.shadow_since) ?? '',
    overlay: parseOverlay(row.overlay),
    matched_prs: Number(row.matched_prs ?? 0),
    false_tightening_events: Number(row.false_tightening_events ?? 0),
    override_events: Number(row.override_events ?? 0),
    promoted_at: iso(row.promoted_at),
    promoted_by: row.promoted_by ? String(row.promoted_by) : null,
    last_evaluated_at: iso(row.last_evaluated_at),
    last_trigger: parseTrigger(row.last_trigger),
    created_at: iso(row.created_at) ?? '',
    updated_at: iso(row.updated_at) ?? '',
  };
}

function mapObservation(row: Row): TighteningObservation {
  const reasons = jsonArray(row.trigger_reasons).filter((reason): reason is string => typeof reason === 'string');
  return {
    id: Number(row.id),
    repository_id: String(row.repository_id),
    risk_type_id: String(row.risk_type_id),
    observed_at: iso(row.observed_at) ?? '',
    window_start: iso(row.window_start) ?? '',
    window_end: iso(row.window_end) ?? '',
    baseline_start: iso(row.baseline_start) ?? '',
    baseline_end: iso(row.baseline_end) ?? '',
    window_merged: Number(row.window_merged ?? 0),
    baseline_merged: Number(row.baseline_merged ?? 0),
    window_escapes: Number(row.window_escapes ?? 0),
    baseline_escapes: Number(row.baseline_escapes ?? 0),
    window_rate: row.window_rate == null ? null : Number(row.window_rate),
    baseline_rate: row.baseline_rate == null ? null : Number(row.baseline_rate),
    nightly_consecutive_failures: Number(row.nightly_consecutive_failures ?? 0),
    triggered: row.triggered === true || Number(row.triggered) === 1,
    trigger_reasons: reasons,
    action: (row.action === 'tightened' || row.action === 'manual_merge' ? row.action : 'none') as TighteningObservation['action'],
    details: (jsonValue(row.details) as Record<string, unknown> | null) ?? {},
  };
}

function mapEscapeCandidate(row: Row): EscapeCandidateView {
  const attributions = jsonArray(row.attributions)
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item))
    .map((item): EscapeAttribution => ({
      outcome_kind: String(item.outcome_kind ?? ''),
      confidence: String(item.confidence ?? ''),
      evidence_type: String(item.evidence_type ?? ''),
      evidence_ref: String(item.evidence_ref ?? ''),
      detected_at: String(item.detected_at ?? ''),
    }));
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    pr_number: Number(row.pr_number),
    title: String(row.title ?? ''),
    merged_at: iso(row.merged_at),
    outcome_kinds: jsonArray(row.outcome_kinds).map(String),
    attributions,
    status: String(row.status) as EscapeCandidateStatus,
    resolved_by: row.resolved_by ? String(row.resolved_by) : null,
    resolved_at: iso(row.resolved_at),
    reason: String(row.reason ?? ''),
    eval_set_id: row.eval_set_id ? String(row.eval_set_id) : null,
    eval_task_id: row.eval_task_id ? String(row.eval_task_id) : null,
    detected_at: iso(row.detected_at) ?? '',
  };
}

export async function readTighteningState(store: Store, repositoryId: string, riskTypeId: string): Promise<TighteningStateRow | undefined> {
  const [row] = await store.pg.sql`SELECT * FROM approval_tightening_state WHERE repository_id=${repositoryId} AND risk_type_id=${riskTypeId}`;
  return row ? mapState(row) : undefined;
}

export async function listTighteningStates(store: Store, repositoryId: string): Promise<TighteningStateRow[]> {
  const rows = await store.pg.sql`SELECT * FROM approval_tightening_state WHERE repository_id=${repositoryId} ORDER BY risk_type_id ASC`;
  return rows.map(mapState);
}

export async function listTighteningObservations(store: Store, repositoryId: string, riskTypeId: string | undefined, limit = 20): Promise<TighteningObservation[]> {
  const rows = riskTypeId
    ? await store.pg.sql`SELECT * FROM approval_tightening_observations WHERE repository_id=${repositoryId} AND risk_type_id=${riskTypeId} ORDER BY observed_at DESC, id DESC LIMIT ${limit}`
    : await store.pg.sql`SELECT * FROM approval_tightening_observations WHERE repository_id=${repositoryId} ORDER BY observed_at DESC, id DESC LIMIT ${limit}`;
  return rows.map(mapObservation);
}

export interface TighteningEventView {
  id: number;
  repository_id: string;
  risk_type_id: string;
  kind: string;
  actor_id: string | null;
  reason: string;
  from_state: unknown;
  to_state: unknown;
  created_at: string;
}

export async function listTighteningEvents(store: Store, repositoryId: string, riskTypeId?: string, limit = 50): Promise<TighteningEventView[]> {
  const rows = riskTypeId
    ? await store.pg.sql`SELECT * FROM approval_tightening_events WHERE repository_id=${repositoryId} AND risk_type_id=${riskTypeId} ORDER BY created_at DESC, id DESC LIMIT ${limit}`
    : await store.pg.sql`SELECT * FROM approval_tightening_events WHERE repository_id=${repositoryId} ORDER BY created_at DESC, id DESC LIMIT ${limit}`;
  return rows.map(row => ({
    id: Number(row.id),
    repository_id: String(row.repository_id),
    risk_type_id: String(row.risk_type_id),
    kind: String(row.kind),
    actor_id: row.actor_id ? String(row.actor_id) : null,
    reason: String(row.reason ?? ''),
    from_state: jsonValue(row.from_state),
    to_state: jsonValue(row.to_state),
    created_at: iso(row.created_at) ?? '',
  }));
}

export async function readEffectiveApprovalPolicy(store: Store, repositoryId: string): Promise<{
  base: StoredApprovalPolicy;
  effective: ApprovalPolicyDocument;
  enforced_risk_types: string[];
}> {
  const base = await readApprovalPolicy(store, repositoryId);
  const rows = await store.pg.sql`SELECT risk_type_id, overlay FROM approval_tightening_state
    WHERE repository_id=${repositoryId} AND mode='enforced' AND overlay IS NOT NULL`;
  const overlays = new Map<string, TighteningOverlay>();
  for (const row of rows) {
    const overlay = parseOverlay(row.overlay);
    if (overlay) overlays.set(String(row.risk_type_id), overlay);
  }
  return {
    base,
    effective: applyTighteningOverlays(base.policy, overlays),
    enforced_risk_types: [...overlays.keys()].sort(),
  };
}

export async function listEscapeCandidates(store: Store, repositoryId: string, options: { status?: EscapeCandidateStatus; limit?: number } = {}): Promise<EscapeCandidateView[]> {
  const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 50)));
  const rows = options.status
    ? await store.pg.sql`SELECT * FROM approval_escape_candidates WHERE repository_id=${repositoryId} AND status=${options.status} ORDER BY detected_at DESC, id DESC LIMIT ${limit}`
    : await store.pg.sql`SELECT * FROM approval_escape_candidates WHERE repository_id=${repositoryId} ORDER BY detected_at DESC, id DESC LIMIT ${limit}`;
  return rows.map(mapEscapeCandidate);
}

export async function readEscapeCandidate(store: Store, repositoryId: string, id: string): Promise<EscapeCandidateView | undefined> {
  const [row] = await store.pg.sql`SELECT * FROM approval_escape_candidates WHERE repository_id=${repositoryId} AND id=${id}`;
  return row ? mapEscapeCandidate(row) : undefined;
}

export async function readTrackedCommentTarget(store: Store, repositoryId: string): Promise<number | null> {
  const [row] = await store.pg.sql`SELECT tracked_comment_issue FROM approval_alert_settings WHERE repository_id=${repositoryId}`;
  const target = row?.tracked_comment_issue == null ? null : Number(row.tracked_comment_issue);
  return target && Number.isSafeInteger(target) && target > 0 ? target : null;
}

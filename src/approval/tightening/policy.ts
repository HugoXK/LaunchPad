import type { ApprovalCount, ApprovalPolicyDocument, ApprovalRiskType, ApprovalSignalId } from '../types.js';
import {
  APPROVAL_TIGHTENING_DEFAULTS,
  TIGHTENING_REQUIRED_SIGNALS,
  type TighteningAction,
  type TighteningOverlay,
  type TighteningTriggerInfo,
} from './types.js';

const DAY_MS = 86_400_000;

export interface LowHumanPrRow {
  human_approvals_count?: number | null;
  policy_required_humans?: number | null;
  human_participants_tier?: string | null;
}

/**
 * The escape denominator: merged PRs released through the low-human path only. A PR counts when it merged with fewer
 * human approvals than the policy required for it (0 required counts as the 1-human default), or, for legacy rows
 * without a recorded policy requirement, when it had zero human participants/approvals. Full-review PRs are excluded.
 */
export function isLowHumanPath(row: LowHumanPrRow): boolean {
  const count = Number.isFinite(Number(row.human_approvals_count)) ? Math.max(0, Number(row.human_approvals_count)) : 0;
  if (row.policy_required_humans !== null && row.policy_required_humans !== undefined) {
    const required = Number(row.policy_required_humans);
    if (Number.isFinite(required)) return count < Math.max(1, required);
  }
  return row.human_participants_tier === 'zero' || count === 0;
}

/** True when an attribution lands within the 30-day escape horizon after the PR merged. */
export function escapeWithinHorizon(mergedAt: string, detectedAt: string): boolean {
  const merged = Date.parse(mergedAt);
  const detected = Date.parse(detectedAt);
  if (!Number.isFinite(merged) || !Number.isFinite(detected)) return false;
  return detected >= merged && detected - merged <= APPROVAL_TIGHTENING_DEFAULTS.escapeHorizonDays * DAY_MS;
}

export interface TriggerInput {
  windowMerged: number;
  baselineMerged: number;
  windowEscapes: number;
  baselineEscapes: number;
  nightlyConsecutiveFailures: number;
}

/**
 * Pure tighten trigger: rate/count signals require the minimum sample per (repo, risk type); a scheduled regression red
 * twice consecutively is an independent repo-level signal.
 */
export function evaluateTighteningTrigger(input: TriggerInput): TighteningTriggerInfo {
  const windowMerged = Math.max(0, Math.trunc(input.windowMerged));
  const baselineMerged = Math.max(0, Math.trunc(input.baselineMerged));
  const windowEscapes = Math.max(0, Math.trunc(input.windowEscapes));
  const baselineEscapes = Math.max(0, Math.trunc(input.baselineEscapes));
  const nightly = Math.max(0, Math.trunc(input.nightlyConsecutiveFailures));
  const windowRate = windowMerged > 0 ? windowEscapes / windowMerged : null;
  const baselineRate = baselineMerged > 0 ? baselineEscapes / baselineMerged : null;
  const thresholdRate = Math.max(
    APPROVAL_TIGHTENING_DEFAULTS.rateMultiplier * (baselineRate ?? 0),
    APPROVAL_TIGHTENING_DEFAULTS.rateFloor,
  );
  const reasons: string[] = [];
  if (windowMerged >= APPROVAL_TIGHTENING_DEFAULTS.minMergedPrs) {
    if (windowRate !== null && windowRate > thresholdRate) reasons.push('escape_rate_above_threshold');
    if (windowEscapes >= APPROVAL_TIGHTENING_DEFAULTS.minEscapeEvents) reasons.push('escape_events_at_least_2');
  }
  if (nightly >= APPROVAL_TIGHTENING_DEFAULTS.nightlyConsecutiveRed) reasons.push('nightly_regression_red_2x');
  return {
    triggered: reasons.length > 0,
    reasons,
    window_rate: windowRate,
    baseline_rate: baselineRate,
    threshold_rate: thresholdRate,
    window_merged: windowMerged,
    baseline_merged: baselineMerged,
    window_escapes: windowEscapes,
    baseline_escapes: baselineEscapes,
    nightly_consecutive_failures: nightly,
  };
}

const asCount = (value: number): ApprovalCount => (value >= 2 ? 2 : value >= 1 ? 1 : 0);
const uniqueSignals = (base: readonly ApprovalSignalId[], extra: readonly ApprovalSignalId[]): ApprovalSignalId[] => {
  const out: ApprovalSignalId[] = [];
  for (const signal of [...base, ...extra]) if (!out.includes(signal)) out.push(signal);
  return out;
};

/**
 * One-step tightening ladder over the risk type's current effective requirements:
 * +1 approval (cap 2) and require `ai_review_clean` + `security_clean`; once at cap with both signals, switch that risk
 * type to manual merge (no auto-enqueue). Never lowers any requirement; returns action "none" at the top of the ladder.
 */
export function nextTighteningStep(
  base: Pick<ApprovalRiskType, 'required_approvals' | 'required_signals' | 'auto_enqueue_when_green'>,
  current: TighteningOverlay | null,
): { overlay: TighteningOverlay | null; action: Exclude<TighteningAction, 'none'> | 'none'; changed: boolean } {
  const currentApprovals = asCount(Math.max(base.required_approvals, current?.min_required_approvals ?? 0));
  const currentSignals = uniqueSignals(base.required_signals, current?.required_signals ?? []);
  const manualMerge = current?.manual_merge === true;
  const autoEnqueue = base.auto_enqueue_when_green && !manualMerge;
  const atCapAndSignals = currentApprovals >= 2 && TIGHTENING_REQUIRED_SIGNALS.every(signal => currentSignals.includes(signal));
  if (atCapAndSignals) {
    if (autoEnqueue) {
      return {
        overlay: { min_required_approvals: 2, required_signals: currentSignals, manual_merge: true },
        action: 'manual_merge',
        changed: true,
      };
    }
    return {
      overlay: current ?? { min_required_approvals: 2, required_signals: currentSignals, manual_merge: false },
      action: 'none',
      changed: false,
    };
  }
  const nextApprovals = asCount(Math.min(2, currentApprovals + 1));
  const nextSignals = uniqueSignals(currentSignals, TIGHTENING_REQUIRED_SIGNALS);
  const changed = nextApprovals !== currentApprovals || nextSignals.length !== currentSignals.length;
  if (!changed) return { overlay: current, action: 'none', changed: false };
  return {
    overlay: { min_required_approvals: nextApprovals, required_signals: nextSignals, manual_merge: manualMerge },
    action: 'tightened',
    changed: true,
  };
}

/** Applies one risk type's tightening overlay monotonically on top of its base definition (max approvals, signal union, no auto-enqueue if manual merge). */
export function applyTighteningOverlay(riskType: ApprovalRiskType, overlay: TighteningOverlay | null | undefined): ApprovalRiskType {
  if (!overlay) return riskType;
  const minApprovals = asCount(Number.isFinite(Number(overlay.min_required_approvals)) ? Number(overlay.min_required_approvals) : 0);
  const requiredApprovals = asCount(Math.max(riskType.required_approvals, minApprovals));
  const signals = uniqueSignals(riskType.required_signals, overlay.required_signals ?? []);
  return {
    ...riskType,
    required_approvals: requiredApprovals,
    required_signals: signals,
    auto_enqueue_when_green: riskType.auto_enqueue_when_green && !overlay.manual_merge,
  };
}

/** Returns a policy copy with the given risk type overlays applied; all other fields stay intact. */
export function applyTighteningOverlays(
  policy: ApprovalPolicyDocument,
  overlays: ReadonlyMap<string, TighteningOverlay>,
): ApprovalPolicyDocument {
  if (!overlays.size) return policy;
  return {
    ...policy,
    risk_types: policy.risk_types.map(type => applyTighteningOverlay(type, overlays.get(type.id))),
  };
}

export interface PromotionGateInput {
  mode: 'shadow' | 'enforced';
  shadowSince: string;
  now: string;
  matchedPrs: number;
  falseTighteningEvents: number;
  overrideEvents: number;
  hasTightening: boolean;
}

export interface PromotionGateResult {
  allowed: boolean;
  reasons: string[];
  metrics: {
    shadow_days: number;
    matched_prs: number;
    false_tightening_events: number;
    override_events: number;
    override_rate: number;
  };
}

/**
 * Shadow -> enforced gate (explicit human promotion only): ≥14 days in shadow, ≥10 matched PRs, zero false-tightening
 * events, override rate ≤5%, and an actual recorded tightening to enforce.
 */
export function evaluatePromotionGate(input: PromotionGateInput): PromotionGateResult {
  const shadowStart = Date.parse(input.shadowSince);
  const now = Date.parse(input.now);
  const shadowDays = Number.isFinite(shadowStart) && Number.isFinite(now) ? Math.max(0, (now - shadowStart) / DAY_MS) : 0;
  const matched = Math.max(0, Math.trunc(input.matchedPrs));
  const overrideRate = matched > 0 ? Math.max(0, input.overrideEvents) / matched : 0;
  const reasons: string[] = [];
  if (input.mode === 'enforced') reasons.push('already_enforced');
  if (!input.hasTightening) reasons.push('no_tightening_recorded');
  if (shadowDays < APPROVAL_TIGHTENING_DEFAULTS.shadowMinDays) reasons.push('shadow_window_too_short');
  if (matched < APPROVAL_TIGHTENING_DEFAULTS.shadowMinMatchedPrs) reasons.push('matched_prs_too_few');
  if (input.falseTighteningEvents > 0) reasons.push('false_tightening_events_present');
  if (overrideRate > APPROVAL_TIGHTENING_DEFAULTS.maxOverrideRate) reasons.push('override_rate_too_high');
  return {
    allowed: reasons.length === 0,
    reasons,
    metrics: {
      shadow_days: shadowDays,
      matched_prs: matched,
      false_tightening_events: Math.max(0, Math.trunc(input.falseTighteningEvents)),
      override_events: Math.max(0, Math.trunc(input.overrideEvents)),
      override_rate: overrideRate,
    },
  };
}

/** Human-readable alert body reused by the tracked-repo thread comment and notification payload. */
export function tighteningAlertBody(input: {
  repositoryFullName?: string;
  riskTypeId: string;
  action: Exclude<TighteningAction, 'none'>;
  mode: 'shadow' | 'enforced';
  trigger: TighteningTriggerInfo;
  overlay: TighteningOverlay;
}): string {
  const percent = (value: number | null) => (value === null ? 'n/a' : `${(value * 100).toFixed(2)}%`);
  return [
    `LaunchPad approval tightening alert (${input.mode})`,
    input.repositoryFullName ? `Repository: ${input.repositoryFullName}` : null,
    `Risk type: ${input.riskTypeId}`,
    `Action: ${input.action === 'manual_merge' ? 'manual merge (auto-enqueue disabled)' : 'one-step tightening'}`,
    `Trigger: ${input.trigger.reasons.join(', ') || 'none'}`,
    `Window: ${input.trigger.window_escapes}/${input.trigger.window_merged} escapes (${percent(input.trigger.window_rate)}), baseline ${input.trigger.baseline_escapes}/${input.trigger.baseline_merged} (${percent(input.trigger.baseline_rate)}), threshold ${percent(input.trigger.threshold_rate)}`,
    `Nightly consecutive failures: ${input.trigger.nightly_consecutive_failures}`,
    `Effective overlay: approvals >= ${input.overlay.min_required_approvals}, signals ${input.overlay.required_signals.join(' + ') || 'none'}, auto_enqueue=${input.overlay.manual_merge ? 'false' : 'unchanged'}`,
  ].filter(Boolean).join('\n');
}

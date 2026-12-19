import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  APPROVAL_TIGHTENING_DEFAULTS,
  applyTighteningOverlays,
  escapeWithinHorizon,
  evaluatePromotionGate,
  evaluateTighteningTrigger,
  isLowHumanPath,
  nextTighteningStep,
  tighteningAlertBody,
} from '../../../../dist/approval/index.js';

const riskType = (overrides = {}) => ({
  id: 'routine',
  name: 'Routine',
  description: '',
  positive_examples: [],
  negative_examples: [],
  required_approvals: 0,
  self_approval_counts: false,
  ai_approval_allowed: false,
  required_signals: [],
  auto_enqueue_when_green: true,
  high_risk_sla_hours: 24,
  ...overrides,
});

test('low-human denominator: only merged PRs below the recorded human approval requirement are counted', () => {
  assert.equal(isLowHumanPath({ human_approvals_count: 0, policy_required_humans: 0 }), true);
  assert.equal(isLowHumanPath({ human_approvals_count: 1, policy_required_humans: 0 }), false);
  assert.equal(isLowHumanPath({ human_approvals_count: 0, policy_required_humans: 1 }), true);
  assert.equal(isLowHumanPath({ human_approvals_count: 1, policy_required_humans: 1 }), false);
  assert.equal(isLowHumanPath({ human_approvals_count: 1, policy_required_humans: 2 }), true);
  assert.equal(isLowHumanPath({ human_approvals_count: 2, policy_required_humans: 2 }), false);
  assert.equal(isLowHumanPath({ human_approvals_count: 0, policy_required_humans: null, human_participants_tier: 'zero' }), true);
  assert.equal(isLowHumanPath({ human_approvals_count: 2, policy_required_humans: null, human_participants_tier: 'two_plus' }), false);
});

test('escape horizon is the 30-day window after merge', () => {
  const merged = '2026-12-01T00:00:00.000Z';
  assert.equal(escapeWithinHorizon(merged, '2026-12-01T00:00:00.000Z'), true);
  assert.equal(escapeWithinHorizon(merged, '2026-12-31T00:00:00.000Z'), true);
  assert.equal(escapeWithinHorizon(merged, '2026-12-31T00:00:01.000Z'), false);
  assert.equal(escapeWithinHorizon(merged, '2026-11-30T23:59:59.000Z'), false);
  assert.equal(escapeWithinHorizon('not-a-date', merged), false);
});

test('trigger: minimum sample gate, max(2x baseline, 5%) rate floor, >=2 escapes and 2x nightly red', () => {
  // Too few merged PRs: rate and count triggers stay off, but nightly red is independent.
  const small = evaluateTighteningTrigger({ windowMerged: 9, baselineMerged: 40, windowEscapes: 5, baselineEscapes: 0, nightlyConsecutiveFailures: 0 });
  assert.equal(small.triggered, false);
  assert.deepEqual(small.reasons, []);

  // 5% floor: 14 merged PRs with 1 escape = 7.14% > 5% (baseline 0 -> 2x baseline 0, floor 5%).
  const floor = evaluateTighteningTrigger({ windowMerged: 14, baselineMerged: 56, windowEscapes: 1, baselineEscapes: 0, nightlyConsecutiveFailures: 0 });
  assert.equal(floor.triggered, true);
  assert.deepEqual(floor.reasons, ['escape_rate_above_threshold']);
  assert.equal(floor.threshold_rate, 0.05);

  // Baseline 5/56 = 8.9% -> threshold 17.9%; 2/14 = 14.3% does not trigger rate, but 2 escapes triggers the count signal.
  const count = evaluateTighteningTrigger({ windowMerged: 14, baselineMerged: 56, windowEscapes: 2, baselineEscapes: 5, nightlyConsecutiveFailures: 0 });
  assert.equal(count.triggered, true);
  assert.deepEqual(count.reasons, ['escape_events_at_least_2']);
  assert.ok(Math.abs(count.threshold_rate - 2 * (5 / 56)) < 1e-12);

  // 3/14 = 21.4% > the 17.9% threshold triggers the rate signal too.
  const rate = evaluateTighteningTrigger({ windowMerged: 14, baselineMerged: 56, windowEscapes: 3, baselineEscapes: 5, nightlyConsecutiveFailures: 0 });
  assert.equal(rate.triggered, true);
  assert.ok(rate.reasons.includes('escape_rate_above_threshold'));
  assert.ok(rate.reasons.includes('escape_events_at_least_2'));

  // Consecutive nightly red triggers even with no merged PRs.
  const nightly = evaluateTighteningTrigger({ windowMerged: 0, baselineMerged: 0, windowEscapes: 0, baselineEscapes: 0, nightlyConsecutiveFailures: 2 });
  assert.equal(nightly.triggered, true);
  assert.deepEqual(nightly.reasons, ['nightly_regression_red_2x']);
});

test('ladder: one step at a time, cap 2 approvals, require ai_review_clean + security_clean, then manual merge, never lowers', () => {
  const base = riskType({ required_approvals: 0, required_signals: ['ci_green'], auto_enqueue_when_green: true });
  const step1 = nextTighteningStep(base, null);
  assert.equal(step1.action, 'tightened');
  assert.equal(step1.overlay.min_required_approvals, 1);
  assert.deepEqual(step1.overlay.required_signals, ['ci_green', 'ai_review_clean', 'security_clean']);
  assert.equal(step1.overlay.manual_merge, false);

  const step2 = nextTighteningStep(base, step1.overlay);
  assert.equal(step2.action, 'tightened');
  assert.equal(step2.overlay.min_required_approvals, 2);
  assert.equal(step2.overlay.required_signals.includes('ai_review_clean'), true);
  assert.equal(step2.overlay.required_signals.includes('security_clean'), true);

  const step3 = nextTighteningStep(base, step2.overlay);
  assert.equal(step3.action, 'manual_merge');
  assert.equal(step3.overlay.manual_merge, true);
  assert.equal(step3.overlay.min_required_approvals, 2);

  const top = nextTighteningStep(base, step3.overlay);
  assert.equal(top.action, 'none');
  assert.equal(top.changed, false);

  // Already at cap with both signals: goes straight to manual merge.
  const capped = riskType({ required_approvals: 2, required_signals: ['ai_review_clean', 'security_clean'], auto_enqueue_when_green: true });
  assert.equal(nextTighteningStep(capped, null).action, 'manual_merge');

  // Auto-enqueue already off: nothing further to tighten once at cap with both signals.
  const manual = riskType({ required_approvals: 2, required_signals: ['ai_review_clean', 'security_clean'], auto_enqueue_when_green: false });
  assert.equal(nextTighteningStep(manual, null).action, 'none');

  // Overlay is monotonic: a higher base requirement or extra signal is never lowered.
  const applied = applyTighteningOverlays(
    {
      definitions_version: '2026-12-approval-policy-v1', mode: 'enforced', background: '', invariants: [], human_decision_triggers: [],
      risk_types: [riskType({ required_approvals: 2, required_signals: ['e2e_green'], auto_enqueue_when_green: true })],
    },
    new Map([['routine', { min_required_approvals: 1, required_signals: ['ai_review_clean', 'security_clean'], manual_merge: true }]]),
  );
  assert.equal(applied.risk_types[0].required_approvals, 2);
  assert.deepEqual(applied.risk_types[0].required_signals, ['e2e_green', 'ai_review_clean', 'security_clean']);
  assert.equal(applied.risk_types[0].auto_enqueue_when_green, false);
  assert.equal(APPROVAL_TIGHTENING_DEFAULTS.minMergedPrs, 10);
});

test('promotion gate: explicit human promotion only after 14d shadow, 10 matched PRs, zero false tightenings and <=5% override rate', () => {
  const base = {
    mode: 'shadow',
    shadowSince: '2026-12-01T00:00:00.000Z',
    now: '2026-12-15T00:00:00.000Z',
    matchedPrs: 10,
    falseTighteningEvents: 0,
    overrideEvents: 0,
    hasTightening: true,
  };
  const pass = evaluatePromotionGate(base);
  assert.equal(pass.allowed, true);
  assert.deepEqual(pass.reasons, []);
  assert.equal(Math.round(pass.metrics.shadow_days), 14);

  const cases = [
    [{ now: '2026-12-14T23:59:59.000Z' }, 'shadow_window_too_short'],
    [{ matchedPrs: 9 }, 'matched_prs_too_few'],
    [{ falseTighteningEvents: 1 }, 'false_tightening_events_present'],
    [{ overrideEvents: 1, matchedPrs: 10 }, 'override_rate_too_high'],
    [{ hasTightening: false }, 'no_tightening_recorded'],
    [{ mode: 'enforced' }, 'already_enforced'],
  ];
  for (const [patch, reason] of cases) {
    const result = evaluatePromotionGate({ ...base, ...patch });
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.includes(reason), `expected ${reason}, got ${result.reasons.join(',')}`);
  }
  // 5% override rate is allowed by the rate check alone (zero false-tightening still independently required).
  const fivePct = evaluatePromotionGate({ ...base, matchedPrs: 20, overrideEvents: 1 });
  assert.equal(fivePct.metrics.override_rate, 0.05);
  assert.equal(fivePct.reasons.includes('override_rate_too_high'), false);
});

test('alert body states mode, risk type, action and trigger evidence', () => {
  const trigger = evaluateTighteningTrigger({ windowMerged: 14, baselineMerged: 56, windowEscapes: 2, baselineEscapes: 0, nightlyConsecutiveFailures: 0 });
  const body = tighteningAlertBody({
    repositoryFullName: 'acme/core',
    riskTypeId: 'routine',
    action: 'tightened',
    mode: 'shadow',
    trigger,
    overlay: { min_required_approvals: 1, required_signals: ['ai_review_clean', 'security_clean'], manual_merge: false },
  });
  assert.match(body, /shadow/);
  assert.match(body, /routine/);
  assert.match(body, /one-step tightening/);
  assert.match(body, /escape_events_at_least_2/);
  assert.match(body, /2\/14 escapes \(14\.29%\)/);
});

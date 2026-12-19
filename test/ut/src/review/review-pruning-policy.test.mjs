import test from 'node:test';
import assert from 'node:assert/strict';
import { builtinReviewRuleIds, normalizeRuleId, ruleCategory } from '../../../../dist/review/rule-catalog.js';
import {
  DEFAULT_HOTSPOT_SETTINGS,
  REVIEW_PRUNING_DEFAULTS,
  computeHotspotDirectories,
  defectSignature,
  directoryOfPath,
  evaluateRulePruning,
  normalizeClusterPath,
} from '../../../../dist/review/pruning/policy.js';
import { validateReview } from '../../../../dist/review/findings.js';
import { validateReviewDelivery } from '../../../../dist/review/post-review-input.js';

test('stable rule IDs accept built-ins, skill:<name> and check:<key>, and reject unknown values', () => {
  assert.equal(normalizeRuleId('review.security'), 'review.security');
  assert.equal(normalizeRuleId('  review.concurrency  '), 'review.concurrency');
  assert.equal(normalizeRuleId('skill:My-Skill'), 'skill:my-skill');
  assert.equal(normalizeRuleId('check:workflow-protected-path'), 'check:workflow-protected-path');
  assert.equal(ruleCategory('review.security'), 'security');
  assert.equal(ruleCategory('skill:my-skill'), 'skill');
  assert.equal(ruleCategory('check:workflow-protected-path'), 'check');
  assert.ok(builtinReviewRuleIds.includes('review.general'));
  for (const invalid of [undefined, null, '', 'review.unknown', 'skill:', 'check:a/b', 'a'.repeat(121), 42]) {
    assert.equal(normalizeRuleId(invalid), null, `should reject ${String(invalid)}`);
  }
});

test('90d pruning gate: <20 exposures is insufficient; zero adoption or <10% adoption with >50% dismissal suggests', () => {
  assert.deepEqual(REVIEW_PRUNING_DEFAULTS, {
    windowDays: 90, minExposures: 20, adoptionFloor: 0.10, dismissalThreshold: 0.50,
    clusterWindowDays: 180, clusterMinOccurrences: 2, rawRetentionDays: 180,
    hotspotWindowDays: 30, hotspotTopN: 5, hotspotMinHits: 3, hotspotConcurrencyThreshold: 3,
  });
  const base = { rule_id: 'review.logic', category: 'logic' };
  const insufficient = evaluateRulePruning({ ...base, exposures: 19, adopted: 0, dismissed: 15 });
  assert.equal(insufficient.status, 'insufficient_data');
  assert.equal(insufficient.suggestion, null);
  const zero = evaluateRulePruning({ ...base, exposures: 20, adopted: 0, dismissed: 0 });
  assert.equal(zero.status, 'ok');
  assert.equal(zero.suggestion, 'zero_adoption');
  const noise = evaluateRulePruning({ ...base, exposures: 20, adopted: 1, dismissed: 15 });
  assert.equal(noise.suggestion, 'high_noise');
  const adoptionBoundary = evaluateRulePruning({ ...base, exposures: 20, adopted: 2, dismissed: 12 });
  assert.equal(adoptionBoundary.suggestion, null, '10% adoption is not below the floor');
  const dismissalBoundary = evaluateRulePruning({ ...base, exposures: 20, adopted: 1, dismissed: 10 });
  assert.equal(dismissalBoundary.suggestion, null, '50% dismissal is not above the threshold');
  const healthy = evaluateRulePruning({ ...base, exposures: 20, adopted: 15, dismissed: 1 });
  assert.equal(healthy.suggestion, null);
});

test('defect signatures normalize path case, separators and leading prefixes', () => {
  assert.equal(normalizeClusterPath(' .\\SRC\\Tasks\\Request.TS '), 'src/tasks/request.ts');
  assert.equal(normalizeClusterPath('//src//tasks//request.ts'), 'src/tasks/request.ts');
  assert.equal(normalizeClusterPath('src/tasks/request.ts?x=1#L2'), 'src/tasks/request.ts');
  assert.equal(normalizeClusterPath(undefined), '(none)');
  assert.equal(directoryOfPath('src/tasks/request.ts'), 'src/tasks');
  assert.equal(directoryOfPath('README.md'), '(root)');
  assert.equal(defectSignature('check:lock-order', 'src/a.ts'), 'check|check:lock-order|src/a.ts');
});

test('hotspot directories count one hit per PR, respect min hits/top N, and alert on open PR concurrency', () => {
  const events = [
    { pr_number: 1, path: 'src/hot/a.ts', ever_conflicted: true, is_high_risk: false },
    { pr_number: 1, path: 'src/hot/b.ts', ever_conflicted: true, is_high_risk: true },
    { pr_number: 2, path: 'src/hot/c.ts', ever_conflicted: false, is_high_risk: true },
    { pr_number: 3, path: 'src/hot/d.ts', ever_conflicted: true, is_high_risk: false },
    { pr_number: 4, path: 'src/cool/a.ts', ever_conflicted: true, is_high_risk: false },
    { pr_number: 5, path: 'src/cool/b.ts', ever_conflicted: true, is_high_risk: false },
    { pr_number: 6, path: 'README.md', ever_conflicted: true, is_high_risk: false },
    { pr_number: 7, path: 'README.md', ever_conflicted: true, is_high_risk: false },
    { pr_number: 8, path: 'README.md', ever_conflicted: true, is_high_risk: false },
  ];
  const open = [
    { pr_number: 1, path: 'src/hot/a.ts' },
    { pr_number: 2, path: 'src/hot/c.ts' },
    { pr_number: 3, path: 'src/hot/d.ts' },
    { pr_number: 9, path: 'src/hot/e.ts' },
    { pr_number: 10, path: 'src/hot/f.ts' },
  ];
  const hotspots = computeHotspotDirectories(events, open, DEFAULT_HOTSPOT_SETTINGS);
  assert.equal(hotspots.length, 2);
  const hot = hotspots.find(item => item.directory === 'src/hot');
  assert.ok(hot);
  assert.equal(hot.hits, 3);
  assert.deepEqual(hot.pr_numbers, [1, 2, 3]);
  assert.equal(hot.conflict_hits, 2);
  assert.equal(hot.high_risk_hits, 2);
  assert.equal(hot.concurrent_open_prs, 5);
  assert.equal(hot.alert, true);
  const root = hotspots.find(item => item.directory === '(root)');
  assert.ok(root);
  assert.equal(root.hits, 3);
  assert.equal(root.concurrent_open_prs, 0);
  assert.equal(root.alert, false);
  const loose = computeHotspotDirectories(events, open, { ...DEFAULT_HOTSPOT_SETTINGS, hotspot_min_hits: 2, hotspot_top_n: 1 });
  assert.equal(loose.length, 1);
  assert.ok(loose[0].hits >= 2);
});

test('finish_review and post_review reject invalid rule_id and normalize valid skill/check IDs', () => {
  const validFinding = {
    title: 'A title', severity: 'high', body: 'Body', format: 'discussion', selection_reason: 'Why',
    actionable: true, within_goal: true, requires_human_decision: false,
  };
  const review = validateReview({ summary: 'Summary', findings: [{ ...validFinding, rule_id: 'skill:MyRule' }] });
  assert.equal(review.findings[0].rule_id, 'skill:myrule');
  assert.throws(() => validateReview({ summary: 'Summary', findings: [{ ...validFinding, rule_id: 'made-up' }] }),
    error => error?.code === 'model_finding_invalid');

  const task = { kind: 'review.pr', object_number: 7 };
  const delivery = validateReviewDelivery(task, { summary: 'Summary', findings: [{ ...validFinding, rule_id: 'check:Migration-66' }] });
  assert.equal(delivery.ok, true);
  assert.equal(delivery.value.findings[0].rule_id, 'check:migration-66');
  const invalid = validateReviewDelivery(task, { summary: 'Summary', findings: [{ ...validFinding, rule_id: 'review.nope' }] });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.error, 'invalid_arguments');
  assert.match(invalid.error.detail, /rule_id/);
});

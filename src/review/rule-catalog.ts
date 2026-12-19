/**
 * Stable rule IDs for review telemetry (#48 S3). Rule IDs are assigned at publication time and stored with each
 * finding in `pr_ai_review_findings.rule_id`; they are not permissions or prompts and never widen tool access.
 */
export const builtinReviewRules = [
  { id: 'review.logic', category: 'logic' },
  { id: 'review.concurrency', category: 'concurrency' },
  { id: 'review.resource-leak', category: 'resource-leak' },
  { id: 'review.security', category: 'security' },
  { id: 'review.api-compat', category: 'api-compat' },
  { id: 'review.error-handling', category: 'error-handling' },
  { id: 'review.performance', category: 'performance' },
  { id: 'review.goal', category: 'goal' },
  { id: 'review.fit', category: 'fit' },
  { id: 'review.simpler', category: 'simpler' },
  { id: 'review.proof', category: 'proof' },
  { id: 'review.general', category: 'general' },
] as const;

export const builtinReviewRuleIds = builtinReviewRules.map(rule => rule.id) as readonly string[];
const categories = new Map<string, string>(builtinReviewRules.map(rule => [rule.id, rule.category]));

export function normalizeRuleId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120) return null;
  if (categories.has(trimmed)) return trimmed;
  const match = /^(skill|check):([a-z0-9][a-z0-9._-]{0,79})$/.exec(trimmed.toLowerCase());
  return match ? `${match[1]}:${match[2]}` : null;
}

/** Category used for the defect signature; derived only from the stable rule ID. */
export function ruleCategory(ruleId: string): string {
  return categories.get(ruleId) ?? (ruleId.startsWith('skill:') ? 'skill' : ruleId.startsWith('check:') ? 'check' : 'unknown');
}

import { Redactor } from '../../agent/common.js';
import { configuredRedactor, publicText, registeredRedactor } from '../../core/redaction.js';
import { REVIEW_CREDENTIAL_PATTERNS } from '../../review/pre-scan.js';
import type { Store } from '../../storage/database.js';

const marker = '[REDACTED]';

// High-confidence credential shapes that are not registered secrets of this deployment. They mirror
// the deterministic review pre-scan patterns plus secret-like formats the console already redacts.
const secretPatterns: Array<[RegExp, string]> = [
  ...REVIEW_CREDENTIAL_PATTERNS.map(({ pattern }): [RegExp, string] => [
    new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g'),
    marker,
  ]),
  [/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, marker],
  [/\bBearer\s+[\w.~+/-]{8,}/g, 'Bearer ' + marker],
  [/\b(?:sk-[A-Za-z0-9_-]{12,}|rrt_[\w.-]{20,})\b/g, marker],
  [/\b(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[REDACTED]@'],
];

/** Redacts registered deployment credentials and high-confidence credential formats from replay text. */
export function redactReplayText(text: string, redactor: Redactor): string {
  let clean = publicText(text, redactor);
  for (const [pattern, replacement] of secretPatterns) clean = clean.replace(pattern, replacement);
  return clean;
}

/** The redactor for one repository's replay snapshots and prompts: deployment-wide plus project-scoped secrets. */
export function replayRedactor(store: Store, repositoryId: string): Redactor {
  const redactor = registeredRedactor(store, new Redactor());
  for (const value of configuredRedactor(store, repositoryId).values) redactor.addExact(value);
  return redactor;
}

export function replayRedact<T>(value: T, redactor: Redactor): T {
  if (typeof value === 'string') return redactReplayText(value, redactor) as T;
  if (Array.isArray(value)) return value.map(item => replayRedact(item, redactor)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replayRedact(item, redactor)])) as T;
  }
  return value;
}

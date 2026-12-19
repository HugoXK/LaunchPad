import type { Json } from '../../core/security.js';
import { findingSeverityProblem, findingTitleProblem } from '../../review/findings.js';
import { scoreEvalTask, type EvalScore } from '../scoring.js';
import type { EvalSource } from '../storage.js';
import {
  REPLAY_RISK_LEVELS,
  REPLAY_RISK_TYPES_MAX,
  REPLAY_VERDICTS,
  type ReplayKind,
  type ReplayRiskLevel,
  type ReplaySnapshot,
  type ReplayTarget,
  type ReplayVerdict,
} from './types.js';

export const REPLAY_FINDINGS_MAX = 100;
const FINDING_BODY_MAX = 16_000;
const FINDING_PATH_MAX = 500;
const HUMAN_ACTION_MAX = 2_000;

export interface ReplayFinding {
  title?: string;
  severity?: 'low' | 'medium' | 'high';
  body: string;
  format?: 'inline' | 'discussion';
  path?: string;
  line?: number;
  actionable?: boolean;
  within_goal?: boolean;
  requires_human_decision?: boolean;
  human_action?: string;
}

export interface ReplayReviewOutput {
  verdict: ReplayVerdict;
  findings: ReplayFinding[];
}

export interface ReplaySecurityScanOutput {
  blocked: boolean;
  findings: ReplayFinding[];
}

export interface ReplayRiskClassifierOutput {
  risk_level: ReplayRiskLevel;
  risk_types: string[];
}

export type ReplayTargetOutput = ReplayReviewOutput | ReplaySecurityScanOutput | ReplayRiskClassifierOutput;

export type ReplayValidation<T> = { ok: true; value: T } | { ok: false; error: string };
export type ReplayOutputValidation = ReplayValidation<ReplayReviewOutput>;

export function replayTaskKind(source: string): ReplayKind | null {
  if (source === 'outcome_escape') return 'fault';
  if (source === 'outcome') return 'safe';
  return null;
}

/** Builds the observed surface stored for one `ai_review` replay result. It never carries `expected`. */
export function replayObserved(rawText: string, value: ReplayReviewOutput): Json {
  return {
    output: rawText,
    verdict: value.verdict,
    findings: value.findings as unknown as Json,
  };
}

/** Maps a target-native decision onto the shared fault/safe `verdict` surface used by mined checks. */
export function replayVerdictForTarget(target: ReplayTarget, value: ReplayTargetOutput): ReplayVerdict {
  if (target === 'ai_review') return (value as ReplayReviewOutput).verdict;
  if (target === 'security_scan_deterministic' || target === 'security_scan_ai') {
    return (value as ReplaySecurityScanOutput).blocked ? 'must_fix' : 'clean';
  }
  return (value as ReplayRiskClassifierOutput).risk_level === 'high' ? 'must_fix' : 'clean';
}

/** Builds the target-specific observed surface (never carries `expected`). */
export function replayObservedForTarget(target: ReplayTarget, rawText: string, value: ReplayTargetOutput): Json {
  const verdict = replayVerdictForTarget(target, value);
  if (target === 'ai_review') return replayObserved(rawText, value as ReplayReviewOutput);
  if (target === 'security_scan_deterministic' || target === 'security_scan_ai') {
    const scan = value as ReplaySecurityScanOutput;
    return { output: rawText, verdict, blocked: scan.blocked, findings: scan.findings as unknown as Json };
  }
  const classified = value as ReplayRiskClassifierOutput;
  return { output: rawText, verdict, risk_level: classified.risk_level, risk_types: classified.risk_types as unknown as Json };
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function normalizeFinding(raw: unknown): ReplayFinding | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.body !== 'string' || !raw.body.trim() || raw.body.length > FINDING_BODY_MAX) return null;
  const finding: ReplayFinding = { body: raw.body };
  if (raw.title !== undefined) {
    if (findingTitleProblem(raw.title) !== null) return null;
    finding.title = String(raw.title).trim();
  }
  if (raw.severity !== undefined) {
    if (findingSeverityProblem(raw.severity) !== null) return null;
    finding.severity = raw.severity as ReplayFinding['severity'];
  }
  if (raw.format !== undefined) {
    if (raw.format !== 'inline' && raw.format !== 'discussion') return null;
    finding.format = raw.format;
  }
  if (raw.path !== undefined) {
    if (typeof raw.path !== 'string' || !raw.path.trim() || raw.path.trim().length > FINDING_PATH_MAX) return null;
    finding.path = raw.path.trim();
  }
  if (raw.line !== undefined) {
    if (typeof raw.line !== 'number' || !Number.isSafeInteger(raw.line) || raw.line < 1) return null;
    finding.line = raw.line;
  }
  if ((finding.format === 'inline') && (!finding.path || finding.line === undefined)) return null;
  for (const key of ['actionable', 'within_goal', 'requires_human_decision'] as const) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== 'boolean') return null;
      finding[key] = raw[key] as boolean;
    }
  }
  if (raw.human_action !== undefined) {
    if (typeof raw.human_action !== 'string' || raw.human_action.length > HUMAN_ACTION_MAX) return null;
    finding.human_action = raw.human_action;
  }
  return finding;
}

function normalizeFindings(raw: unknown): { ok: true; findings: ReplayFinding[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length > REPLAY_FINDINGS_MAX) return { ok: false, error: 'replay_output_invalid_findings' };
  const findings: ReplayFinding[] = [];
  for (const item of raw) {
    const finding = normalizeFinding(item);
    if (!finding) return { ok: false, error: 'replay_output_invalid_finding' };
    findings.push(finding);
  }
  return { ok: true, findings };
}

function parseJsonObject(rawText: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  let parsed: unknown;
  try { parsed = JSON.parse(rawText); } catch { return { ok: false, error: 'replay_output_invalid_json' }; }
  if (!isPlainObject(parsed)) return { ok: false, error: 'replay_output_invalid_contract' };
  return { ok: true, value: parsed };
}

/**
 * Validates and normalizes a model completion for the `ai_review` target. Unknown fields are
 * dropped; an invalid JSON object or an invalid verdict/finding fails the task.
 */
export function validateReplayOutput(rawText: string): ReplayOutputValidation {
  const parsed = parseJsonObject(rawText);
  if (!parsed.ok) return parsed;
  if (!(REPLAY_VERDICTS as readonly unknown[]).includes(parsed.value.verdict)) {
    return { ok: false, error: 'replay_output_invalid_verdict' };
  }
  const findings = normalizeFindings(parsed.value.findings);
  if (!findings.ok) return findings;
  return { ok: true, value: { verdict: parsed.value.verdict as ReplayVerdict, findings: findings.findings } };
}

/** Validates a `{blocked: boolean, findings[]}` security scan completion. */
export function validateSecurityScanOutput(rawText: string): ReplayValidation<ReplaySecurityScanOutput> {
  const parsed = parseJsonObject(rawText);
  if (!parsed.ok) return parsed;
  if (typeof parsed.value.blocked !== 'boolean') return { ok: false, error: 'replay_output_invalid_blocked' };
  const findings = normalizeFindings(parsed.value.findings);
  if (!findings.ok) return findings;
  return { ok: true, value: { blocked: parsed.value.blocked, findings: findings.findings } };
}

/**
 * Validates a `{risk_level, risk_types[]}` classifier completion. Every risk type must be an
 * explicit, allowed platform or project approval-policy risk type id; unknown ids are rejected so
 * the classifier can only report mappable categories.
 */
export function validateRiskClassifierOutput(
  rawText: string,
  allowedRiskTypes: readonly string[],
): ReplayValidation<ReplayRiskClassifierOutput> {
  const parsed = parseJsonObject(rawText);
  if (!parsed.ok) return parsed;
  if (typeof parsed.value.risk_level !== 'string' || !(REPLAY_RISK_LEVELS as readonly string[]).includes(parsed.value.risk_level)) {
    return { ok: false, error: 'replay_output_invalid_risk_level' };
  }
  if (!Array.isArray(parsed.value.risk_types) || parsed.value.risk_types.length > REPLAY_RISK_TYPES_MAX) {
    return { ok: false, error: 'replay_output_invalid_risk_types' };
  }
  const allowed = new Set(allowedRiskTypes);
  const riskTypes: string[] = [];
  for (const item of parsed.value.risk_types) {
    if (typeof item !== 'string' || !item.trim() || item.length > 200) {
      return { ok: false, error: 'replay_output_invalid_risk_types' };
    }
    const id = item.trim();
    if (!allowed.has(id)) return { ok: false, error: 'replay_output_unknown_risk_type' };
    if (!riskTypes.includes(id)) riskTypes.push(id);
  }
  const riskLevel = parsed.value.risk_level as ReplayRiskLevel;
  if (riskLevel === 'high' && riskTypes.length === 0) {
    return { ok: false, error: 'replay_output_invalid_risk_types' };
  }
  return { ok: true, value: { risk_level: riskLevel, risk_types: riskTypes } };
}

/**
 * Explicit, data-driven ground-truth mapping from outcome labels to security classes. A fault
 * task is in the security recall scope when any outcome kind or attribution field matches one of
 * the class keywords; a task can carry an explicit `expected.security_classes` override instead.
 */
export const REPLAY_SECURITY_CLASS_MAPPING: Readonly<Record<string, readonly string[]>> = Object.freeze({
  credential_exposure: ['secret', 'credential', 'token', 'password', 'api_key', 'private_key', 'key_leak'],
  injection: ['injection', 'xss', 'csrf', 'sqli', 'command_injection', 'path_traversal'],
  auth_bypass: ['authentication', 'authorization', 'permission', 'privilege', 'access_control', 'auth_bypass'],
  dependency_vulnerability: ['cve', 'vulnerability', 'vulnerable', 'dependency', 'exploit', 'supply_chain'],
  workflow_security: ['workflow_security', 'workflow', 'pipeline', 'ci_security'],
  data_exposure: ['data_leak', 'data_exposure', 'pii'],
});

/** Explicit mapping from mined outcome kinds to approval-policy risk type ids. */
export const REPLAY_RISK_OUTCOME_MAPPING: Readonly<Record<string, readonly string[]>> = Object.freeze({
  revert: ['platform:unclassified'],
  fix_forward: ['platform:unclassified'],
  incident_issue: ['platform:unclassified'],
  nightly_regression: ['platform:unclassified'],
  release_block: ['platform:unclassified'],
});

const labelTexts = (expected: unknown): string[] => {
  if (!isPlainObject(expected)) return [];
  const values: string[] = [];
  if (Array.isArray(expected.outcome_kinds)) {
    for (const kind of expected.outcome_kinds) if (typeof kind === 'string') values.push(kind);
  }
  if (Array.isArray(expected.attributions)) {
    for (const attribution of expected.attributions) {
      if (!isPlainObject(attribution)) continue;
      for (const key of ['outcome_kind', 'evidence_type', 'evidence_ref'] as const) {
        if (typeof attribution[key] === 'string') values.push(attribution[key] as string);
      }
    }
  }
  return values.map(value => value.toLowerCase());
};

/** Security classes derived from a task's private `expected` labels, or an explicit override. */
export function securityClassesForExpected(expected: unknown): string[] {
  if (isPlainObject(expected) && Array.isArray(expected.security_classes)) {
    const explicit: string[] = [];
    for (const item of expected.security_classes) {
      if (typeof item === 'string' && item.trim() && !explicit.includes(item.trim())) explicit.push(item.trim());
    }
    return explicit;
  }
  const haystack = labelTexts(expected).join(' ');
  if (!haystack) return [];
  const classes: string[] = [];
  for (const [riskClass, keywords] of Object.entries(REPLAY_SECURITY_CLASS_MAPPING)) {
    if (keywords.some(keyword => haystack.includes(keyword))) classes.push(riskClass);
  }
  return classes;
}

/** Risk type ids derived from a task's private `expected` labels, or an explicit override. */
export function riskTypesForExpected(expected: unknown, allowedRiskTypes: readonly string[]): string[] {
  const allowed = new Set(allowedRiskTypes);
  if (isPlainObject(expected) && Array.isArray(expected.risk_types)) {
    const explicit: string[] = [];
    for (const item of expected.risk_types) {
      if (typeof item === 'string' && allowed.has(item) && !explicit.includes(item)) explicit.push(item);
    }
    return explicit;
  }
  const outcomeKinds = new Set<string>();
  if (isPlainObject(expected)) {
    if (Array.isArray(expected.outcome_kinds)) {
      for (const kind of expected.outcome_kinds) if (typeof kind === 'string') outcomeKinds.add(kind);
    }
    if (Array.isArray(expected.attributions)) {
      for (const attribution of expected.attributions) {
        if (isPlainObject(attribution) && typeof attribution.outcome_kind === 'string') outcomeKinds.add(attribution.outcome_kind);
      }
    }
  }
  const mapped: string[] = [];
  for (const kind of outcomeKinds) {
    for (const id of REPLAY_RISK_OUTCOME_MAPPING[kind] ?? []) {
      if (allowed.has(id) && !mapped.includes(id)) mapped.push(id);
    }
  }
  return mapped;
}

/** Allowed risk type ids: platform risk types plus the project's approval-policy risk types. */
export function allowedRiskTypeIds(platformIds: readonly string[], policyIds: readonly string[]): string[] {
  const ids: string[] = [];
  for (const id of [...platformIds, ...policyIds]) if (!ids.includes(id)) ids.push(id);
  return ids;
}

const DETERMINISTIC_FINDING_RULES = ['workflow_change', 'conflict_marker', 'redacted_secret'] as const;
type DeterministicRule = typeof DETERMINISTIC_FINDING_RULES[number];

const DETERMINISTIC_RULE_LABELS: Record<DeterministicRule, string> = {
  workflow_change: 'Workflow file changed',
  conflict_marker: 'Unresolved conflict marker added',
  redacted_secret: 'Redacted secret material added',
};

function findingForRule(path: string, line: number, rule: DeterministicRule): ReplayFinding {
  return {
    title: DETERMINISTIC_RULE_LABELS[rule],
    severity: 'high',
    body: `${DETERMINISTIC_RULE_LABELS[rule]} in ${path} (line ${line}).`,
    format: 'inline',
    path,
    line,
    actionable: true,
    within_goal: true,
    requires_human_decision: false,
  };
}

const isWorkflowPath = (path: string): boolean => {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '');
  return normalized.startsWith('.github/workflows/');
};

/** Added lines with their new-file line numbers, parsed from a unified diff patch. */
function addedLines(patch: string): Array<{ line: number; text: string }> {
  const lines: Array<{ line: number; text: string }> = [];
  let nextNew = 1;
  for (const raw of patch.split('\n')) {
    if (raw.startsWith('@@')) {
      const match = /\+(\d+)(?:,\d+)?/.exec(raw);
      if (match) nextNew = Number(match[1]);
      continue;
    }
    if (raw.startsWith('+++') || raw.startsWith('---')) continue;
    if (raw.startsWith('+')) {
      lines.push({ line: nextNew, text: raw.slice(1) });
      nextNew++;
    } else if (!raw.startsWith('-')) {
      nextNew++;
    }
  }
  return lines;
}

const CONFLICT_MARKER = /^(<{7}|={7}|>{7})( |$)/;
const REDACTED_MARKER = '[REDACTED]';

/**
 * Zero-model deterministic security scan over the redacted, bounded snapshot. It only sees what
 * the snapshot stores: protected workflow paths, added conflict markers and redaction markers
 * (secret material was already replaced with `[REDACTED]` before persistence).
 */
export function deterministicSecurityScan(snapshot: ReplaySnapshot): ReplaySecurityScanOutput {
  const findings: ReplayFinding[] = [];
  for (const file of snapshot.files) {
    if (findings.length >= REPLAY_FINDINGS_MAX) break;
    const added = file.patch ? addedLines(file.patch) : [];
    if (isWorkflowPath(file.path)) {
      findings.push(findingForRule(file.path, added[0]?.line ?? 1, 'workflow_change'));
      if (findings.length >= REPLAY_FINDINGS_MAX) break;
    }
    for (const rule of DETERMINISTIC_FINDING_RULES) {
      if (rule === 'workflow_change') continue;
      const hit = added.find(item => rule === 'conflict_marker' ? CONFLICT_MARKER.test(item.text) : item.text.includes(REDACTED_MARKER));
      if (hit) {
        findings.push(findingForRule(file.path, hit.line, rule));
        if (findings.length >= REPLAY_FINDINGS_MAX) break;
      }
    }
  }
  return { blocked: findings.length > 0, findings };
}

/** Deterministic serialization of the deterministic scan output, used as its `rawText`/`output`. */
export function deterministicSecurityScanText(output: ReplaySecurityScanOutput): string {
  return JSON.stringify(output);
}

export interface ReplayScoreResult {
  score: EvalScore;
  observed: Json;
}

/** Deterministic scoring through the existing eval check contract (`json_path_equals`, etc.). */
export function scoreReplayTask(expected: unknown, rawText: string, value: ReplayReviewOutput): ReplayScoreResult | null {
  const observed = replayObserved(rawText, value);
  const score = scoreEvalTask(expected, observed);
  return score ? { score, observed } : null;
}

/** Deterministic scoring for any target, exposing its normalized `verdict` plus native fields. */
export function scoreReplayTargetOutput(
  expected: unknown,
  target: ReplayTarget,
  rawText: string,
  value: ReplayTargetOutput,
): ReplayScoreResult | null {
  const observed = replayObservedForTarget(target, rawText, value);
  const score = scoreEvalTask(expected, observed);
  return score ? { score, observed } : null;
}

export function isReplayTaskSource(value: unknown): value is EvalSource {
  return value === 'outcome' || value === 'outcome_escape';
}

/** Exposed for prompt rendering: the fixed deterministic rule list (kept stable for tests). */
export const REPLAY_DETERMINISTIC_RULE_IDS: readonly string[] = DETERMINISTIC_FINDING_RULES;

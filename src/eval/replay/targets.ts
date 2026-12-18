import type { Json } from '../../core/security.js';
import { findingSeverityProblem, findingTitleProblem } from '../../review/findings.js';
import { scoreEvalTask, type EvalScore } from '../scoring.js';
import type { EvalSource } from '../storage.js';
import { REPLAY_VERDICTS, type ReplayKind, type ReplayVerdict } from './types.js';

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

export type ReplayOutputValidation =
  | { ok: true; value: ReplayReviewOutput }
  | { ok: false; error: string };

export function replayTaskKind(source: string): ReplayKind | null {
  if (source === 'outcome_escape') return 'fault';
  if (source === 'outcome') return 'safe';
  return null;
}

/** Builds the observed surface stored for one replay result. It never carries `expected`. */
export function replayObserved(rawText: string, value: ReplayReviewOutput): Json {
  return {
    output: rawText,
    verdict: value.verdict,
    findings: value.findings as unknown as Json,
  };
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

/**
 * Validates and normalizes a model completion for the `ai_review` target. Unknown fields are
 * dropped; an invalid JSON object or an invalid verdict/finding fails the task.
 */
export function validateReplayOutput(rawText: string): ReplayOutputValidation {
  let parsed: unknown;
  try { parsed = JSON.parse(rawText); } catch { return { ok: false, error: 'replay_output_invalid_json' }; }
  if (!isPlainObject(parsed)) return { ok: false, error: 'replay_output_invalid_contract' };
  if (!(REPLAY_VERDICTS as readonly unknown[]).includes(parsed.verdict)) {
    return { ok: false, error: 'replay_output_invalid_verdict' };
  }
  const verdict = parsed.verdict as ReplayVerdict;
  if (!Array.isArray(parsed.findings) || parsed.findings.length > REPLAY_FINDINGS_MAX) {
    return { ok: false, error: 'replay_output_invalid_findings' };
  }
  const findings: ReplayFinding[] = [];
  for (const raw of parsed.findings) {
    const finding = normalizeFinding(raw);
    if (!finding) return { ok: false, error: 'replay_output_invalid_finding' };
    findings.push(finding);
  }
  return { ok: true, value: { verdict, findings } };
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

export function isReplayTaskSource(value: unknown): value is EvalSource {
  return value === 'outcome' || value === 'outcome_escape';
}

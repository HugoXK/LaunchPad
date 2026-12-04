import type { Row, Store } from '../storage/database.js';
import { fail, randomId, type Json } from '../core/security.js';
import { configuredRedactor } from '../core/redaction.js';
import { updateConsoleSkill, validateSkillFiles } from '../roles/skill-library.js';
import { getEvalCandidate, toEvalCandidateView, type EvalCandidateView } from './candidates.js';
import { getEvalRun, type EvalRunSummary } from './runs.js';

const nowIso = () => new Date().toISOString();

export type EvalGateOutcome = 'promoted' | 'rejected' | 'insufficient';

export interface EvalGateRunMetrics {
  complete: boolean;
  graded: number;
  planned: number;
  correct: number | null;
  tokens: number | null;
  /** CO-RSI's prepared benchmark identity; runs only compare when it matches. */
  runtime_id: string | null;
}

export interface EvalGateConfig {
  /** Minimum absolute improvement in the correctness rate. */
  min_delta?: number;
  /** Half-width of the measured A/A band. */
  noise_band?: number;
  /** Maximum allowed candidate/parent token ratio, default 1.2. */
  max_token_ratio?: number;
}

export interface EvalGateKernelVerdict {
  accepted: boolean;
  reason: string;
  branch: string;
  delta_score: number | null;
  delta_cost: number | null;
  floor_ok: boolean;
  cost_ok: boolean;
  cost_allowance: number | null;
  required_delta: number;
}

/** Injected in tests; production asks the pinned CO-RSI sidecar. */
export type EvalGateRunner = (request: {
  parent: { score: number; cost: number };
  candidate: { score: number; cost: number };
  delta: number;
  novelty: number;
}) => Promise<EvalGateKernelVerdict>;

export interface EvalGateDecision {
  decision: EvalGateOutcome;
  reasons: string[];
  delta: number | null;
  required_delta: number;
  noise_band: number;
  token_ratio: number | null;
  kernel: EvalGateKernelVerdict | null;
  parent: EvalGateRunMetrics;
  candidate: EvalGateRunMetrics;
}

export interface EvalGateDecisionView extends EvalGateDecision {
  id: string;
  candidate_id: string;
  parent_run_id: string;
  candidate_run_id: string;
  noise_band_source: 'measured' | 'supplied' | 'default';
  noise_band_run_a: string | null;
  noise_band_run_b: string | null;
  promoted_version: number | null;
  created_at: string;
  created_by: string | null;
}

export function gateRunMetrics(summary: EvalRunSummary): EvalGateRunMetrics {
  return {
    complete: summary.complete,
    graded: summary.graded,
    planned: summary.planned,
    correct: summary.metrics.correct,
    tokens: summary.metrics.tokens,
    runtime_id: summary.runtime_id,
  };
}

function finiteNumber(value: unknown, field: string, fallback: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
    fail(400, 'eval_invalid_' + field, field);
  }
  return value as number;
}

function parseJson(value: unknown): Record<string, any> {
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseStringArray(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function runMetrics(store: Store, runId: string, setId: string, candidateId: string): EvalGateRunMetrics {
  const detail = getEvalRun(store, runId);
  if (detail.run.set_id !== setId) fail(400, 'eval_gate_set_mismatch', 'run_id');
  if (detail.run.split !== 'validation') fail(400, 'eval_gate_split_required', 'run_id');
  if (detail.run.status !== 'completed') fail(409, 'eval_gate_run_open', 'run_id');
  if (detail.run.candidate_id !== null && detail.run.candidate_id !== candidateId) {
    fail(400, 'eval_gate_candidate_mismatch', 'candidate_run_id');
  }
  return gateRunMetrics(detail.summary);
}

/**
 * Runs without fully graded evidence, or without a kernel identity, are `insufficient`: the data to
 * compare does not exist. They are never silently rejected and never promoted.
 */
export function decideEvalGate(
  parent: EvalGateRunMetrics,
  candidate: EvalGateRunMetrics,
  config: EvalGateConfig = {},
  kernel: EvalGateKernelVerdict | null = null,
): EvalGateDecision {
  const minDelta = finiteNumber(config.min_delta, 'min_delta', 0, 1);
  const noiseBand = finiteNumber(config.noise_band, 'noise_band', 0, 1);
  const maxTokenRatio = finiteNumber(config.max_token_ratio, 'max_token_ratio', 1.2, 100);
  const requiredDelta = Math.max(minDelta, noiseBand);
  const base = { required_delta: requiredDelta, noise_band: noiseBand, parent, candidate, kernel };

  const comparable = parent.complete && candidate.complete
    && parent.planned > 0 && candidate.planned > 0
    && parent.graded === parent.planned && candidate.graded === candidate.planned
    && parent.correct !== null && candidate.correct !== null
    && parent.tokens !== null && parent.tokens > 0;
  if (!comparable) {
    return { ...base, decision: 'insufficient', reasons: ['incomplete_run'], delta: null, token_ratio: null };
  }
  if (!parent.runtime_id || !candidate.runtime_id || parent.runtime_id !== candidate.runtime_id) {
    return { ...base, decision: 'insufficient', reasons: ['runtime_mismatch'], delta: null, token_ratio: null };
  }
  if (!kernel) {
    return { ...base, decision: 'insufficient', reasons: ['gate_unavailable'], delta: null, token_ratio: null };
  }
  if (kernel.reason === 'cost_unavailable') {
    return { ...base, decision: 'insufficient', reasons: ['cost_unavailable'], delta: null, token_ratio: null };
  }

  const delta = Number(((candidate.correct as number) - (parent.correct as number)).toFixed(6));
  const tokenRatio = candidate.tokens !== null && candidate.tokens > 0
    ? Number((candidate.tokens / (parent.tokens as number)).toFixed(6))
    : null;
  const reasons: string[] = [];
  if (tokenRatio !== null && tokenRatio > maxTokenRatio) reasons.push('token_ratio_exceeded');
  // The kernel owns the gain/cost rule; the A/A band is LaunchPad's cross-run admission rule.
  if (!(kernel.accepted && kernel.branch === 'gain')) reasons.push(kernel.reason || 'no_strict_improvement');
  return {
    ...base,
    decision: reasons.length ? 'rejected' : 'promoted',
    reasons: reasons.length ? reasons : ['strict_improvement'],
    delta,
    token_ratio: tokenRatio,
  };
}

function kernelVerdict(value: unknown): EvalGateKernelVerdict {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(502, 'eval_gate_invalid');
  const input = value as Record<string, unknown>;
  if (typeof input.accepted !== 'boolean' || typeof input.branch !== 'string' || typeof input.reason !== 'string') {
    fail(502, 'eval_gate_invalid');
  }
  const number = (item: unknown) => (typeof item === 'number' && Number.isFinite(item) ? item : null);
  return {
    accepted: input.accepted as boolean,
    reason: (input.reason as string).slice(0, 200),
    branch: (input.branch as string).slice(0, 40),
    delta_score: number(input.delta_score),
    delta_cost: number(input.delta_cost),
    floor_ok: input.floor_ok === true,
    cost_ok: input.cost_ok === true,
    cost_allowance: number(input.cost_allowance),
    required_delta: number(input.required_delta) ?? 0,
  };
}

/** Ask the pinned sidecar; a missing or malformed verdict fails the request instead of promoting. */
export async function askEvalGate(
  runner: EvalGateRunner,
  parent: EvalGateRunMetrics,
  candidate: EvalGateRunMetrics,
  delta: number,
  novelty: number,
): Promise<EvalGateKernelVerdict> {
  if (parent.tokens === null || candidate.tokens === null) return kernelVerdict({
    accepted: false, reason: 'cost_unavailable', branch: 'unavailable',
    delta_score: null, delta_cost: null, floor_ok: false, cost_ok: false, cost_allowance: null, required_delta: delta,
  });
  if (parent.correct === null || candidate.correct === null || parent.tokens <= 0) {
    return kernelVerdict({
      accepted: false, reason: 'cost_unavailable', branch: 'unavailable',
      delta_score: null, delta_cost: null, floor_ok: false, cost_ok: false, cost_allowance: null, required_delta: delta,
    });
  }
  let verdict: unknown;
  try {
    verdict = await runner({
      parent: { score: parent.correct, cost: parent.tokens },
      candidate: { score: candidate.correct, cost: candidate.tokens },
      delta,
      novelty,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    fail(503, 'eval_gate_unavailable', undefined, { reason: message.slice(0, 500) });
  }
  return kernelVerdict(verdict);
}

export function toEvalGateDecisionView(row: Row): EvalGateDecisionView {
  const metrics = parseJson(row.metrics);
  return {
    id: String(row.id),
    candidate_id: String(row.candidate_id),
    parent_run_id: String(row.parent_run_id),
    candidate_run_id: String(row.candidate_run_id),
    decision: String(row.decision) as EvalGateOutcome,
    reasons: parseStringArray(row.reasons),
    delta: metrics.delta ?? null,
    required_delta: Number(metrics.required_delta ?? 0),
    noise_band: Number(row.noise_band ?? 0),
    noise_band_source: (String(row.noise_band_source ?? 'default')) as EvalGateDecisionView['noise_band_source'],
    noise_band_run_a: row.noise_band_run_a == null ? null : String(row.noise_band_run_a),
    noise_band_run_b: row.noise_band_run_b == null ? null : String(row.noise_band_run_b),
    token_ratio: metrics.token_ratio ?? null,
    kernel: (metrics.kernel ?? null) as EvalGateKernelVerdict | null,
    parent: (metrics.parent ?? {}) as EvalGateRunMetrics,
    candidate: (metrics.candidate ?? {}) as EvalGateRunMetrics,
    promoted_version: row.promoted_version == null ? null : Number(row.promoted_version),
    created_at: String(row.created_at),
    created_by: row.created_by == null ? null : String(row.created_by),
  };
}

function noveltyOf(candidate: EvalCandidateView): number {
  // CO-RSI attributes changes to declared components; a change under `skills/` is a skills
  // component, `AGENTS.md` is the prompt component. Anything else is its top-level family.
  const components = new Set<string>();
  for (const change of candidate.changes) {
    if (change.path === 'AGENTS.md') components.add('prompt');
    else if (change.path.startsWith('skills/')) components.add('skills');
    else components.add(change.path.split('/')[0] || 'other');
  }
  return components.size;
}

export async function decideAndRecordEvalGate(
  store: Store,
  candidateId: string,
  input: {
    parent_run_id?: unknown;
    candidate_run_id?: unknown;
    min_delta?: unknown;
    noise_band?: unknown;
    noise_band_run_a?: unknown;
    noise_band_run_b?: unknown;
    max_token_ratio?: unknown;
  },
  actor: string,
  runner: EvalGateRunner,
): Promise<EvalGateDecisionView> {
  const candidate = getEvalCandidate(store, candidateId);
  if (candidate.status !== 'validated') fail(409, 'eval_candidate_not_eligible', 'id', { status: candidate.status });
  if (typeof input.parent_run_id !== 'string' || !input.parent_run_id) fail(400, 'eval_invalid_parent_run_id', 'parent_run_id');
  if (typeof input.candidate_run_id !== 'string' || !input.candidate_run_id) fail(400, 'eval_invalid_candidate_run_id', 'candidate_run_id');
  const parentRunId = input.parent_run_id as string;
  const candidateRunId = input.candidate_run_id as string;

  const parent = runMetrics(store, parentRunId, candidate.set_id, candidate.id);
  const candidateMetrics = runMetrics(store, candidateRunId, candidate.set_id, candidate.id);

  let noiseBand = input.noise_band as number | undefined;
  let noiseBandSource: EvalGateDecisionView['noise_band_source'] =
    input.noise_band === undefined || input.noise_band === null ? 'default' : 'supplied';
  let noiseBandRunA: string | null = null;
  let noiseBandRunB: string | null = null;
  if (input.noise_band_run_a !== undefined || input.noise_band_run_b !== undefined) {
    if (typeof input.noise_band_run_a !== 'string' || !input.noise_band_run_a
        || typeof input.noise_band_run_b !== 'string' || !input.noise_band_run_b) {
      fail(400, 'eval_invalid_noise_band_run', 'noise_band_run_a');
    }
    const measured = measureEvalNoiseBand(store, input.noise_band_run_a as string, input.noise_band_run_b as string);
    if (measured.runtime_id !== parent.runtime_id || measured.runtime_id !== candidateMetrics.runtime_id) {
      fail(400, 'eval_noise_band_runtime_mismatch', 'noise_band_run_a');
    }
    noiseBand = measured.noise_band;
    noiseBandSource = 'measured';
    noiseBandRunA = measured.run_a;
    noiseBandRunB = measured.run_b;
  }

  const requiredDelta = Math.max(
    finiteNumber(input.min_delta, 'min_delta', 0, 1),
    finiteNumber(noiseBand, 'noise_band', 0, 1),
  );
  const kernel = await askEvalGate(runner, parent, candidateMetrics, requiredDelta, noveltyOf(candidate));
  const decision = decideEvalGate(parent, candidateMetrics, {
    min_delta: input.min_delta as number | undefined,
    noise_band: noiseBand,
    max_token_ratio: input.max_token_ratio as number | undefined,
  }, kernel);

  const id = randomId();
  store.transaction(() => {
    store.run(
      `INSERT INTO eval_gate_decisions(id,candidate_id,parent_run_id,candidate_run_id,decision,reasons,metrics,noise_band,noise_band_source,noise_band_run_a,noise_band_run_b,created_at,created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, candidateId, parentRunId, candidateRunId, decision.decision, JSON.stringify(decision.reasons),
      JSON.stringify({
        delta: decision.delta,
        required_delta: decision.required_delta,
        token_ratio: decision.token_ratio,
        kernel: decision.kernel,
        parent: decision.parent,
        candidate: decision.candidate,
      }),
      decision.noise_band, noiseBandSource, noiseBandRunA, noiseBandRunB, nowIso(), actor,
    );
    store.audit(actor, 'eval.gate_decided', id + ':' + decision.decision, candidate.repository_id);
  });
  return toEvalGateDecisionView(store.get('SELECT * FROM eval_gate_decisions WHERE id=?', id)!);
}

/**
 * Measured A/A band: two completed runs of the same artifact on the same split and the same kernel
 * identity. The absolute difference of their correctness rates is the smallest improvement that
 * cannot be attributed to run-to-run noise.
 */
export interface EvalNoiseBandMeasurement {
  noise_band: number;
  run_a: string;
  run_b: string;
  set_id: string;
  split: string;
  runtime_id: string;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>).sort()
      .map(key => JSON.stringify(key) + ':' + stableJson((value as Record<string, unknown>)[key]));
    return '{' + entries.join(',') + '}';
  }
  return JSON.stringify(value ?? null);
}

export function measureEvalNoiseBand(store: Store, runAId: string, runBId: string): EvalNoiseBandMeasurement {
  const a = getEvalRun(store, runAId);
  const b = getEvalRun(store, runBId);
  if (a.run.status !== 'completed' || b.run.status !== 'completed') fail(409, 'eval_noise_band_incomplete', 'run_id');
  if (a.run.set_id !== b.run.set_id) fail(400, 'eval_noise_band_set_mismatch', 'run_id');
  if (a.run.split !== b.run.split) fail(400, 'eval_noise_band_split_mismatch', 'run_id');
  if (stableJson(a.run.target) !== stableJson(b.run.target)) fail(400, 'eval_noise_band_target_mismatch', 'run_id');
  if (a.summary.graded !== a.summary.planned || b.summary.graded !== b.summary.planned) {
    fail(409, 'eval_noise_band_unavailable', 'run_id');
  }
  if (a.summary.metrics.correct === null || b.summary.metrics.correct === null) fail(409, 'eval_noise_band_unavailable', 'run_id');
  const runtimeId = a.run.runtime_id;
  if (!runtimeId || runtimeId !== b.run.runtime_id) fail(400, 'eval_noise_band_runtime_mismatch', 'run_id');
  const stableRuntimeId = runtimeId as string;
  return {
    noise_band: Number(Math.abs((a.summary.metrics.correct as number) - (b.summary.metrics.correct as number)).toFixed(6)),
    run_a: runAId,
    run_b: runBId,
    set_id: a.run.set_id,
    split: a.run.split,
    runtime_id: stableRuntimeId,
  };
}

export function listEvalGateDecisions(store: Store, candidateId: string): EvalGateDecisionView[] {
  return store.all('SELECT * FROM eval_gate_decisions WHERE candidate_id=? ORDER BY created_at DESC, id DESC', candidateId)
    .map(toEvalGateDecisionView);
}

type SkillFile = { path: string; content: string; encoding: string; executable?: boolean };

function skillFileInputs(files: SkillFile[]) {
  return files.map(file => ({
    path: file.path,
    content: file.content,
    encoding: file.encoding,
    ...(file.executable ? { executable: true } : {}),
  }));
}

function parseStoredSkillFiles(raw: unknown): { path: string; sha256: string }[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((file): file is Record<string, unknown> => Boolean(file) && typeof file === 'object')
      .filter(file => typeof file.path === 'string' && typeof file.sha256 === 'string')
      .map(file => ({ path: String(file.path), sha256: String(file.sha256) }));
  } catch {
    return [];
  }
}

/**
 * Proves the file set about to be minted is exactly the validated diff: same changed-path set as
 * `candidate.changes`, every content difference declared, and no path outside the frozen Scope.
 */
function validatePromotionArtifact(
  store: Store,
  candidate: EvalCandidateView,
  files: unknown,
): { files: SkillFile[] } {
  const redactor = configuredRedactor(store);
  const validated = validateSkillFiles(files, { redact: value => redactor.text(value), field: 'files' });

  const parentRow = store.get(
    'SELECT files FROM skill_versions WHERE skill_id=? AND version=?',
    candidate.skill_id, candidate.parent_version,
  );
  if (!parentRow) fail(404, 'skill_version_not_found', 'parent_version');
  const parentHashes = new Map(parseStoredSkillFiles(parentRow!.files).map(file => [file.path, file.sha256]));
  const mintedHashes = new Map(validated.files.map(file => [file.path, file.sha256]));
  const declared = new Map(candidate.changes.map(change => [change.path, change.change]));

  const mismatched: string[] = [];
  for (const [path, hash] of mintedHashes) {
    if (parentHashes.get(path) === hash) continue;
    if (!declared.has(path) || declared.get(path) === 'deleted') mismatched.push(path);
  }
  for (const [path, kind] of declared) {
    if (kind === 'deleted') {
      if (mintedHashes.has(path)) mismatched.push(path);
    } else if (!mintedHashes.has(path)) {
      mismatched.push(path);
    }
  }
  for (const path of parentHashes.keys()) {
    if (!mintedHashes.has(path) && declared.get(path) !== 'deleted') mismatched.push(path);
  }
  if (mismatched.length) {
    fail(409, 'eval_candidate_artifact_mismatch', 'files', { paths: [...new Set(mismatched)].slice(0, 20) });
  }
  // A validated candidate has an empty violation list; a stored nonempty one means the frozen Scope
  // itself changed after admission, which promotion must not paper over.
  if (candidate.violations.length) {
    fail(409, 'eval_candidate_artifact_out_of_scope', 'files', { paths: candidate.violations.map(item => item.path).slice(0, 20) });
  }
  return { files: validated.files as SkillFile[] };
}

/**
 * Promotes a validated candidate by minting the next immutable skill version. The skill head must
 * still equal the candidate's parent version: a human edit after evaluation makes the candidate
 * stale, and silently overwriting it would lose their work.
 */
export function promoteEvalCandidate(
  store: Store,
  decisionId: string,
  input: { files?: unknown },
  actor: string,
): { candidate: EvalCandidateView; version: number } {
  const row = store.get('SELECT * FROM eval_gate_decisions WHERE id=?', decisionId);
  if (!row) fail(404, 'eval_gate_not_found', 'id');
  if (String(row!.decision) !== 'promoted') fail(409, 'eval_gate_not_promoted', 'id', { decision: String(row!.decision) });
  const candidate = getEvalCandidate(store, String(row!.candidate_id));
  if (candidate.status !== 'validated') fail(409, 'eval_candidate_not_eligible', 'id', { status: candidate.status });
  if (!candidate.skill_id) fail(409, 'eval_candidate_has_no_skill', 'id');
  const skillId = candidate.skill_id as string;

  const current = store.get('SELECT latest_version FROM skills WHERE id=?', skillId);
  if (!current) fail(404, 'skill_not_found', 'skill_id');
  const currentVersion = Number(current!.latest_version);
  if (currentVersion !== candidate.parent_version) {
    fail(409, 'eval_candidate_stale', 'id', { parent_version: candidate.parent_version, current_version: currentVersion });
  }

  const artifact = validatePromotionArtifact(store, candidate, input.files);
  const result = updateConsoleSkill(store, candidate.repository_id, skillId, {
    expected_version: currentVersion,
    files: skillFileInputs(artifact.files),
  }, actor);
  if (!result.created) fail(409, 'eval_candidate_no_diff', 'files');

  store.transaction(() => {
    store.run('UPDATE eval_gate_decisions SET promoted_version=? WHERE id=?', result.version.version, decisionId);
    store.run("UPDATE eval_candidates SET status='promoted' WHERE id=?", candidate.id);
    store.audit(actor, 'eval.candidate_promoted', candidate.id + '@' + result.version.version, candidate.repository_id);
  });
  return { candidate: toEvalCandidateView(store.get('SELECT * FROM eval_candidates WHERE id=?', candidate.id)!), version: result.version.version };
}

/**
 * Rolls a promoted candidate back to the parent skill version. The restore is only accepted while
 * head is still the version the promotion minted; any newer human edit wins over a stale rollback.
 */
export function rollbackEvalCandidate(store: Store, candidateId: string, actor: string): EvalCandidateView {
  const candidate = getEvalCandidate(store, candidateId);
  if (candidate.status !== 'promoted') fail(409, 'eval_candidate_not_promoted', 'id', { status: candidate.status });
  if (!candidate.skill_id) fail(409, 'eval_candidate_has_no_skill', 'id');
  const skillId = candidate.skill_id as string;
  const promoted = store.get(
    "SELECT promoted_version FROM eval_gate_decisions WHERE candidate_id=? AND decision='promoted' AND promoted_version IS NOT NULL ORDER BY created_at DESC LIMIT 1",
    candidate.id,
  );
  if (!promoted || promoted.promoted_version == null) fail(409, 'eval_candidate_not_promoted', 'id');
  const promotedVersion = Number(promoted!.promoted_version);
  const current = store.get('SELECT latest_version FROM skills WHERE id=?', skillId);
  if (!current) fail(404, 'skill_not_found', 'skill_id');
  const currentVersion = Number(current!.latest_version);
  if (currentVersion !== promotedVersion) {
    fail(409, 'eval_candidate_stale', 'id', { promoted_version: promotedVersion, current_version: currentVersion });
  }
  const parent = store.get('SELECT files FROM skill_versions WHERE skill_id=? AND version=?', skillId, candidate.parent_version);
  if (!parent) fail(404, 'skill_version_not_found', 'parent_version');
  const files = JSON.parse(String(parent!.files));
  if (!Array.isArray(files)) fail(500, 'eval_parent_version_corrupt', 'parent_version');
  updateConsoleSkill(store, candidate.repository_id, skillId, {
    expected_version: currentVersion,
    files: (files as any[]).map(file => ({
      path: file.path,
      content: file.content,
      ...(file.encoding ? { encoding: file.encoding } : {}),
      ...(file.executable ? { executable: true } : {}),
    })),
  }, actor);

  store.transaction(() => {
    store.run("UPDATE eval_candidates SET status='rolled_back' WHERE id=?", candidate.id);
    store.audit(actor, 'eval.candidate_rolled_back', candidate.id, candidate.repository_id);
  });
  return toEvalCandidateView(store.get('SELECT * FROM eval_candidates WHERE id=?', candidate.id)!);
}

/** Default gate: the pinned sidecar, never a local reimplementation of the cost rule. */
export function sidecarGate(env = process.env): EvalGateRunner {
  return async request => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const { spawn } = await import('node:child_process');
    const directory = mkdtempSync(join(tmpdir(), 'launchpad-gate-'));
    const path = join(directory, 'request.json');
    try {
      writeFileSync(path, JSON.stringify(request), { encoding: 'utf-8', mode: 0o600 });
      const python = env.BOT_EVAL_PYTHON || 'python3';
      const home = env.BOT_EVAL_RSI_HOME || fileURLToPath(new URL('../../rsi', import.meta.url));
      const combined = [home, env.PYTHONPATH].filter(Boolean).join(':');
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(python, ['-m', 'launchpad_rsi', 'gate', '--request', path], {
          env: { ...env, PYTHONPATH: combined }, stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '', stderr = '';
        const limit = 1_000_000;
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('gate sidecar timed out')); }, 30_000);
        timer.unref?.();
        child.stdout.on('data', chunk => { if (stdout.length < limit) stdout += String(chunk); });
        child.stderr.on('data', chunk => { if (stderr.length < limit) stderr += String(chunk); });
        child.on('error', error => { clearTimeout(timer); reject(error); });
        child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
      });
      if (result.code !== 0) throw new Error(`gate sidecar exited ${result.code}: ${result.stderr.trim().slice(0, 500)}`);
      return JSON.parse(result.stdout) as EvalGateKernelVerdict;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

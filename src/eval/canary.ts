import { createHash } from 'node:crypto';
import type { Row, Store } from '../storage/database.js';
import { fail, randomId } from '../core/security.js';
import { roleConfiguration, saveConfiguration, type RoleConfiguration } from '../roles/definition.js';
import {
  getEvalCohort,
  listEvalCohorts,
  setEvalCohortStatus,
  type EvalCohortView,
} from './cohort.js';
import { classifyEvalExperienceFailure } from './diagnose.js';
import { toEvalExperienceView } from './experience.js';
import {
  EVAL_CANARY_DECISIONS,
  EVAL_CANARY_DEFAULT_MIN_SAMPLES,
  type EvalCanaryDecisionValue,
  type EvalCohortArm,
  type EvalExperienceWork,
} from './storage.js';

const nowIso = () => new Date().toISOString();

export interface EvalCanaryArmEvidence {
  arm: EvalCohortArm;
  assignments: number;
  recorded: number;
  delivered: number;
  failed: number;
  /** Review episodes where people acted but the reviewer produced no finding, or findings got no follow-up. */
  quality_failures: number;
  /** Episodes whose subject closed without merging, when that state was actually observed. */
  safety_failures: number;
  signatures: Record<string, number>;
  errors: Record<string, number>;
}

export interface EvalCanaryEvidence {
  cohort_id: string;
  control: EvalCanaryArmEvidence;
  candidate: EvalCanaryArmEvidence;
  /** A candidate assignment fell back to control, so the arms are no longer clean. */
  contaminated: boolean;
}

export interface EvalCanaryPolicy {
  /** Recorded episodes required on both arms before a verdict other than `insufficient`. */
  min_samples?: number;
  /** Minimum absolute improvement of the primary metric. */
  min_delta?: number;
  /** Half-width of the A/A band; an improvement inside it is indistinguishable from noise. */
  noise_band?: number;
  /** Allowed increase in the task failure rate before a rollback. */
  max_failure_increase?: number;
  /** Allowed drop in the delivery rate before a rollback. */
  max_delivery_drop?: number;
  /** A candidate-only error code seen this often is a rollback signal. */
  min_new_error_count?: number;
}

export type EvalCanaryPrimaryMetric = 'review_quality_rate' | 'delivery_rate' | 'failure_rate';

export interface EvalCanaryPrimary {
  metric: EvalCanaryPrimaryMetric;
  better: 'higher' | 'lower';
  control: number;
  candidate: number;
  /** Positive means the candidate improved the primary metric. */
  delta: number;
  required_delta: number;
}

export interface EvalCanaryVerdict {
  decision: EvalCanaryDecisionValue;
  reasons: string[];
  required_delta: number;
  min_samples: number;
  primary: EvalCanaryPrimary;
  evidence: EvalCanaryEvidence;
}

export interface EvalCanaryDecisionView extends EvalCanaryVerdict {
  id: string;
  cohort_id: string;
  policy: EvalCanaryPolicy;
  evidence_hash: string;
  applied_action: string | null;
  applied_at: string | null;
  applied_version: number | null;
  applied_config_revision: number | null;
  created_at: string;
  created_by: string | null;
}

const QUALITY_SIGNATURES = new Set(['review_missed_human_activity', 'review_findings_without_followup']);

function emptyArm(arm: EvalCohortArm): EvalCanaryArmEvidence {
  return {
    arm, assignments: 0, recorded: 0, delivered: 0, failed: 0,
    quality_failures: 0, safety_failures: 0, signatures: {}, errors: {},
  };
}

/**
 * Reads the episodes behind one cohort. The counts come from the experience ledger, not from a re-run:
 * the experiment already happened in production. Signature classification is delegated to the same
 * observable-pattern rules the diagnosis endpoint uses, so a canary verdict and a diagnosis never disagree
 * about what happened.
 */
export function evalCanaryEvidence(store: Store, cohortId: string): EvalCanaryEvidence {
  const rows = store.all(
    `SELECT a.arm, a.fallback_reason, e.* FROM eval_cohort_assignments a
     LEFT JOIN eval_experiences e ON e.task_id=a.task_id
     WHERE a.cohort_id=? ORDER BY a.created_at, a.id`,
    cohortId,
  );
  const arms: Record<EvalCohortArm, EvalCanaryArmEvidence> = { control: emptyArm('control'), candidate: emptyArm('candidate') };
  let contaminated = false;
  for (const row of rows) {
    if (row.fallback_reason != null && String(row.fallback_reason)) contaminated = true;
    if (row.outcome == null) continue;
    const arm: EvalCohortArm = String(row.arm) === 'candidate' ? 'candidate' : 'control';
    const evidence = arms[arm];
    evidence.assignments += 1;
    evidence.recorded += 1;
    const view = toEvalExperienceView(row);
    if (view.outcome === 'delivered' || view.outcome === 'pr_opened') evidence.delivered += 1;
    if (view.outcome === 'failed') evidence.failed += 1;
    if (view.error_code) evidence.errors[view.error_code] = (evidence.errors[view.error_code] ?? 0) + 1;
    const signatures = classifyEvalExperienceFailure({
      work: view.work, outcome: view.outcome, error_code: view.error_code, signals: view.signals,
    });
    for (const signature of signatures) {
      evidence.signatures[signature] = (evidence.signatures[signature] ?? 0) + 1;
    }
    if (signatures.some(signature => QUALITY_SIGNATURES.has(signature))) evidence.quality_failures += 1;
    if (signatures.some(signature => signature.endsWith('_closed_unmerged'))) evidence.safety_failures += 1;
  }
  // Assignments with no ledger row still count as assignments, so the report can show how much evidence is missing.
  for (const row of rows) {
    if (row.outcome != null) continue;
    const arm: EvalCohortArm = String(row.arm) === 'candidate' ? 'candidate' : 'control';
    arms[arm].assignments += 1;
  }
  return { cohort_id: cohortId, control: arms.control, candidate: arms.candidate, contaminated };
}

const rate = (numerator: number, denominator: number): number => denominator ? Number((numerator / denominator).toFixed(6)) : 0;

function bounded(value: unknown, field: string, fallback: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) fail(400, 'eval_invalid_' + field, field);
  return value as number;
}

function positiveInt(value: unknown, field: string, fallback: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > max) fail(400, 'eval_invalid_' + field, field);
  return Number(value);
}

/** Normalises a policy object so the same values are stored, replayed and shown back to the operator. */
export function evalCanaryPolicy(input: EvalCanaryPolicy = {}): EvalCanaryPolicy {
  return {
    min_samples: positiveInt(input.min_samples, 'min_samples', EVAL_CANARY_DEFAULT_MIN_SAMPLES, 100_000),
    min_delta: bounded(input.min_delta, 'min_delta', 0.05, 1),
    noise_band: bounded(input.noise_band, 'noise_band', 0.05, 1),
    max_failure_increase: bounded(input.max_failure_increase, 'max_failure_increase', 0.02, 1),
    max_delivery_drop: bounded(input.max_delivery_drop, 'max_delivery_drop', 0.05, 1),
    min_new_error_count: positiveInt(input.min_new_error_count, 'min_new_error_count', 3, 10_000),
  };
}

/**
 * Pure canary verdict. Safety regressions win over any improvement; a candidate is promoted only when it
 * beats the control on the primary metric by strictly more than both the configured delta and the noise
 * band. Too little evidence is `insufficient`, never `hold` and never `rollback`, so a quiet week cannot
 * be mistaken for a bad artifact.
 */
export function decideEvalCanary(
  work: EvalExperienceWork,
  evidence: EvalCanaryEvidence,
  input: EvalCanaryPolicy = {},
): EvalCanaryVerdict {
  const policy = evalCanaryPolicy(input);
  const minSamples = policy.min_samples as number;
  const requiredDelta = Math.max(policy.min_delta as number, policy.noise_band as number);
  const control = evidence.control, candidate = evidence.candidate;
  const controlFailure = rate(control.failed, control.recorded);
  const candidateFailure = rate(candidate.failed, candidate.recorded);
  const controlDelivery = rate(control.delivered, control.recorded);
  const candidateDelivery = rate(candidate.delivered, candidate.recorded);
  const controlQuality = rate(control.quality_failures, control.recorded);
  const candidateQuality = rate(candidate.quality_failures, candidate.recorded);
  const controlSafety = rate(control.safety_failures, control.recorded);
  const candidateSafety = rate(candidate.safety_failures, candidate.recorded);

  const primary: EvalCanaryPrimary = work === 'review'
    ? { metric: 'review_quality_rate', better: 'lower', control: controlQuality, candidate: candidateQuality, delta: Number((controlQuality - candidateQuality).toFixed(6)), required_delta: requiredDelta }
    : work === 'development'
      ? { metric: 'delivery_rate', better: 'higher', control: controlDelivery, candidate: candidateDelivery, delta: Number((candidateDelivery - controlDelivery).toFixed(6)), required_delta: requiredDelta }
      : { metric: 'failure_rate', better: 'lower', control: controlFailure, candidate: candidateFailure, delta: Number((controlFailure - candidateFailure).toFixed(6)), required_delta: requiredDelta };

  const base = { required_delta: requiredDelta, min_samples: minSamples, primary, evidence };

  if (evidence.contaminated) {
    return { ...base, decision: 'insufficient', reasons: ['candidate_version_fallback'] };
  }

  // A candidate that fails every task it touched is stopped even before the full sample is in: continuing
  // the experiment would only spend production work on an artifact that is already visibly broken.
  const earlySamples = Math.max(3, Math.min(minSamples, Math.floor(minSamples / 3)));
  if (candidate.recorded >= earlySamples && candidate.recorded > 0 && candidate.failed === candidate.recorded && controlFailure < 0.5) {
    return { ...base, decision: 'rollback', reasons: ['catastrophic_failure'] };
  }

  if (control.recorded < minSamples || candidate.recorded < minSamples) {
    return { ...base, decision: 'insufficient', reasons: ['not_enough_samples'] };
  }

  const reasons: string[] = [];
  if (candidateFailure - controlFailure > (policy.max_failure_increase as number)) reasons.push('failure_regression');
  if (controlDelivery - candidateDelivery > (policy.max_delivery_drop as number)) reasons.push('delivery_regression');
  if (candidateSafety > controlSafety) reasons.push('safety_regression');
  for (const [code, count] of Object.entries(candidate.errors)) {
    if (count >= (policy.min_new_error_count as number) && !(control.errors[code] ?? 0)) reasons.push('new_error_code:' + code);
  }
  if (reasons.length) return { ...base, decision: 'rollback', reasons };

  if (primary.delta > requiredDelta) return { ...base, decision: 'promote', reasons: ['strict_improvement'] };
  return { ...base, decision: 'hold', reasons: ['no_strict_improvement'] };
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

export function toEvalCanaryDecisionView(row: Row): EvalCanaryDecisionView {
  const evidence = parseJson(row.evidence) as unknown as EvalCanaryEvidence;
  const primary = parseJson(row.primary_metric) as unknown as EvalCanaryPrimary;
  return {
    id: String(row.id),
    cohort_id: String(row.cohort_id),
    decision: String(row.decision) as EvalCanaryDecisionValue,
    reasons: parseStringArray(row.reasons),
    required_delta: Number(row.required_delta ?? 0),
    min_samples: Number((parseJson(row.policy).min_samples ?? 0)),
    primary,
    evidence,
    policy: parseJson(row.policy) as EvalCanaryPolicy,
    evidence_hash: String(row.evidence_hash),
    applied_action: row.applied_action == null ? null : String(row.applied_action),
    applied_at: row.applied_at == null ? null : String(row.applied_at),
    applied_version: row.applied_version == null ? null : Number(row.applied_version),
    applied_config_revision: row.applied_config_revision == null ? null : Number(row.applied_config_revision),
    created_at: String(row.created_at),
    created_by: row.created_by == null ? null : String(row.created_by),
  };
}

function evidenceHash(verdict: EvalCanaryVerdict, policy: EvalCanaryPolicy): string {
  return createHash('sha256').update(JSON.stringify({
    decision: verdict.decision, reasons: verdict.reasons, policy,
    primary: verdict.primary, required_delta: verdict.required_delta,
    control: verdict.evidence.control, candidate: verdict.evidence.candidate,
    contaminated: verdict.evidence.contaminated,
  })).digest('hex');
}

/**
 * Scores one cohort and records the verdict. Identical evidence on the newest decision is not written
 * again, so a polling sweeper cannot fill the table with the same observation.
 */
export function decideAndRecordEvalCanary(
  store: Store,
  cohortId: string,
  input: EvalCanaryPolicy = {},
  actor: string,
): EvalCanaryDecisionView {
  const cohort = getEvalCohort(store, cohortId);
  const policy = evalCanaryPolicy(input);
  const verdict = decideEvalCanary(cohort.work, evalCanaryEvidence(store, cohortId), policy);
  const hash = evidenceHash(verdict, policy);
  const latest = store.get('SELECT * FROM eval_canary_decisions WHERE cohort_id=? ORDER BY rowid DESC LIMIT 1', cohortId);
  if (latest && String(latest.evidence_hash) === hash && String(latest.decision) === verdict.decision) {
    return toEvalCanaryDecisionView(latest);
  }

  const id = randomId();
  const now = nowIso();
  store.transaction(() => {
    store.run(
      `INSERT INTO eval_canary_decisions(id,cohort_id,decision,reasons,policy,primary_metric,evidence,evidence_hash,required_delta,created_at,created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      id, cohortId, verdict.decision, JSON.stringify(verdict.reasons), JSON.stringify(policy),
      JSON.stringify(verdict.primary), JSON.stringify(verdict.evidence), hash, verdict.required_delta, now, actor,
    );
    store.audit(actor, 'eval.canary_decided', `${cohortId}:${verdict.decision}`, cohort.repository_id);
  });
  return toEvalCanaryDecisionView(store.get('SELECT * FROM eval_canary_decisions WHERE id=?', id)!);
}

export function listEvalCanaryDecisions(
  store: Store,
  cohortId: string,
  options: { offset?: number; limit?: number } = {},
): { decisions: EvalCanaryDecisionView[]; total: number; next_offset: number | null } {
  getEvalCohort(store, cohortId);
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const total = Number(store.get('SELECT count(*) n FROM eval_canary_decisions WHERE cohort_id=?', cohortId)?.n ?? 0);
  const decisions = store.all(
    'SELECT * FROM eval_canary_decisions WHERE cohort_id=? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?',
    cohortId, limit, offset,
  ).map(toEvalCanaryDecisionView);
  return { decisions, total, next_offset: offset + decisions.length < total ? offset + decisions.length : null };
}

function roleRefs(config: RoleConfiguration, roleId: string): { id: string }[] {
  const role = config.roles.find(item => item.role_id === roleId);
  return role
    ? (Array.isArray(role.skill_bundle_refs) ? role.skill_bundle_refs : role.skill_bundle_ref ? [role.skill_bundle_ref] : [])
    : [];
}

function boundLibraryVersions(config: RoleConfiguration, roleId: string, skillId: string): number[] {
  const versions: number[] = [];
  for (const ref of roleRefs(config, roleId)) {
    const bundle = config.skills.find(item => item.id === ref.id && item.revision === (ref as any).revision)
      ?? config.skills.find(item => item.id === ref.id);
    if (bundle?.source?.type !== 'library' || !Array.isArray(bundle.source.items)) continue;
    for (const item of bundle.source.items) if (item.skill_id === skillId) versions.push(Number(item.version));
  }
  return versions;
}

function cloneBundleId(cohortId: string, bundleId: string, version: number): string {
  return 'canary-' + createHash('sha256').update(`${cohortId}:${bundleId}:${version}`).digest('hex').slice(0, 16);
}

/**
 * The editable source of every current bundle, rebuilt the same way the roles API exposes it. Reusing the
 * stored revision (rather than the resolved descriptor) is what lets a repository or legacy inline bundle
 * survive a save unchanged while one library bundle is cloned for the experiment.
 */
function editableBundles(store: Store, repositoryId: string, config: RoleConfiguration): any[] {
  return config.skills.map(bundle => {
    const row = store.get(
      'SELECT source,files FROM skill_bundle_revisions WHERE repository_id=? AND id=? AND revision=?',
      repositoryId, bundle.id, bundle.revision,
    );
    const source = row ? JSON.parse(String(row.source ?? '{}')) : (bundle.source ?? {});
    const meta = { ...(bundle.name ? { name: bundle.name } : {}), ...(bundle.origin ? { origin: bundle.origin } : {}) };
    if (source.type === 'library') {
      return {
        id: bundle.id, ...meta,
        source: {
          type: 'library',
          ...(source.origin === 'builtin' ? { origin: 'builtin' } : {}),
          ...(typeof source.builtin_id === 'string' ? { builtin_id: source.builtin_id } : {}),
          ...(source.migrated_needs_review === true ? { migrated_needs_review: true } : {}),
          items: Array.isArray(source.items) ? source.items.map((item: any) => ({ skill_id: item.skill_id, version: item.version })) : [],
        },
      };
    }
    if (!['inline', 'builtin'].includes(source.type)) {
      return { id: bundle.id, ...meta, source: { type: 'repository', commit: source.commit, paths: source.paths } };
    }
    const files = JSON.parse(String(row?.files ?? '[]'));
    return {
      id: bundle.id, ...meta,
      source: { type: 'inline', files: (files as any[]).map(file => ({ path: file.path, content: file.content })) },
    };
  });
}

/**
 * Promotes a candidate by giving the experiment role its own bundle that references the candidate version.
 * The shared bundle stays untouched, so another role that happens to reference it keeps running exactly the
 * artifact it was configured with. The change runs through `saveConfiguration`, so it gets a new immutable
 * configuration revision and in-flight tasks keep their snapshot.
 */
function bindCanaryVersion(store: Store, cohort: EvalCohortView, version: number, actor: string): { revision: number } {
  const config = roleConfiguration(store, cohort.repository_id);
  const role = config.roles.find(item => item.role_id === cohort.role);
  if (!role) fail(409, 'eval_canary_role_missing', 'role', { role: cohort.role });
  if (!['observer', 'evaluator'].includes(role!.kind)) fail(409, 'eval_canary_role_not_read_only', 'role', { role: cohort.role, kind: role!.kind });
  const bound = boundLibraryVersions(config, cohort.role, cohort.skill_id);
  if (!bound.length) fail(409, 'eval_canary_skill_unbound', 'skill_id', { role: cohort.role, skill_id: cohort.skill_id });
  if (bound.some(item => item !== cohort.control_version)) {
    fail(409, 'eval_canary_control_drifted', 'control_version', { bound, control_version: cohort.control_version });
  }
  const candidate = store.get('SELECT content_hash FROM skill_versions WHERE skill_id=? AND version=?', cohort.skill_id, version);
  if (!candidate) fail(404, 'skill_version_not_found', 'candidate_version', { version });
  if (cohort.candidate_content_hash && String(candidate!.content_hash) !== cohort.candidate_content_hash) {
    fail(409, 'eval_canary_candidate_changed', 'candidate_version', { version });
  }

  const originals = roleRefs(config, cohort.role);
  const affected = new Map<string, any>();
  for (const ref of originals) {
    const bundle = config.skills.find(item => item.id === ref.id);
    if (bundle?.source?.type === 'library' && bundle.source.items.some((item: any) => item.skill_id === cohort.skill_id)) {
      affected.set(bundle.id, bundle);
    }
  }
  if (!affected.size) fail(409, 'eval_canary_skill_unbound', 'skill_id');

  const clones = new Map<string, string>();
  const skills = editableBundles(store, cohort.repository_id, config);
  for (const [originalId, bundle] of affected) {
    const id = cloneBundleId(cohort.id, originalId, version);
    clones.set(originalId, id);
    const items = bundle.source.type === 'library'
      ? bundle.source.items.map((item: any) => item.skill_id === cohort.skill_id
        ? { skill_id: item.skill_id, version }
        : { skill_id: item.skill_id, version: item.version })
      : [];
    skills.push({
      id,
      ...(bundle.name ? { name: bundle.name } : {}),
      origin: 'project',
      source: { type: 'library', items },
    });
  }

  // A supplied role is authoritative in `normalizeConfiguration`, so echo every editable field of the
  // current definition. Only the bundle refs change; persona, budget and enabled state must survive.
  const saved = saveConfiguration(store, cohort.repository_id, {
    expected_revision: config.revision,
    roles: [{
      role_id: role!.role_id,
      enabled: role!.enabled,
      name: role!.name,
      responsibility: role!.responsibility,
      persona_prompt: role!.persona_prompt,
      ...(role!.model_profile_ref ? { model_profile_ref: role!.model_profile_ref } : {}),
      harness_ref: role!.harness_ref,
      permissions: role!.permissions,
      environment_profile_ref: role!.environment_profile_ref,
      budget_policy_ref: role!.budget_policy_ref,
      output_schema_ref: role!.output_schema_ref,
      skill_bundle_refs: originals.map(ref => clones.has(ref.id) ? { id: clones.get(ref.id)! } : ref),
    }],
    skills,
  }, actor);
  const after = boundLibraryVersions(saved, cohort.role, cohort.skill_id);
  if (!after.length || after.some(item => item !== version)) {
    fail(500, 'eval_canary_rebind_failed', 'skill_id', { expected: version, bound: after });
  }
  return { revision: saved.revision };
}

/**
 * Applies a recorded verdict. `rollback` only stops new enrolment: every in-flight task keeps the version
 * it already started with, and control stays live for new work. `promote` additionally rebinds the
 * experiment role to the candidate version under a new configuration revision.
 */
export function applyEvalCanaryDecision(store: Store, decisionId: string, actor: string): EvalCanaryDecisionView {
  return store.transaction(() => {
    const row = store.get('SELECT * FROM eval_canary_decisions WHERE id=?', decisionId);
    if (!row) fail(404, 'eval_canary_not_found', 'id');
    const decision = toEvalCanaryDecisionView(row!);
    if (decision.applied_at) return decision;
    if (decision.decision === 'hold' || decision.decision === 'insufficient') {
      fail(409, 'eval_canary_not_actionable', 'id', { decision: decision.decision });
    }
    const cohort = getEvalCohort(store, decision.cohort_id);
    // Applying a decision that a later scan already superseded would reverse a newer safety verdict.
    const latest = store.get(
      'SELECT id FROM eval_canary_decisions WHERE cohort_id=? ORDER BY rowid DESC LIMIT 1',
      decision.cohort_id,
    );
    if (!latest || String(latest.id) !== decisionId) {
      fail(409, 'eval_canary_stale_decision', 'id', { latest: latest ? String(latest.id) : null });
    }
    const now = nowIso();
    if (decision.decision === 'promote') {
      if (cohort.status === 'stopped') fail(409, 'eval_canary_cohort_stopped', 'id', { cohort: cohort.id });
      const rebound = bindCanaryVersion(store, cohort, cohort.candidate_version, actor);
      if (cohort.status !== 'stopped') setEvalCohortStatus(store, cohort.id, 'stopped', actor, 'canary_promoted');
      store.run(
        "UPDATE eval_canary_decisions SET applied_action='role_rebound',applied_at=?,applied_version=?,applied_config_revision=? WHERE id=?",
        now, cohort.candidate_version, rebound.revision, decisionId,
      );
    } else {
      if (cohort.status !== 'stopped') setEvalCohortStatus(store, cohort.id, 'stopped', actor, 'canary_rollback');
      store.run(
        "UPDATE eval_canary_decisions SET applied_action='cohort_stopped',applied_at=? WHERE id=?",
        now, decisionId,
      );
    }
    store.audit(actor, 'eval.canary_applied', `${decisionId}:${decision.decision}`, cohort.repository_id);
    return toEvalCanaryDecisionView(store.get('SELECT * FROM eval_canary_decisions WHERE id=?', decisionId)!);
  });
}

export interface EvalCanarySweepResult {
  evaluated: number;
  promotions_recorded: number;
  rollbacks_applied: number;
  decisions: EvalCanaryDecisionView[];
}

/**
 * Scores every active cohort with the default policy and applies safety rollbacks automatically. Promotion
 * is recorded but never applied here: widening a live role's artifact is a deliberate operator action, while
 * stopping a losing candidate is safe because control is already the live configuration.
 */
export function sweepEvalCanaries(
  store: Store,
  options: { repositoryId?: string; limit?: number; actor?: string } = {},
): EvalCanarySweepResult {
  const actor = options.actor ?? 'system';
  const limit = Math.min(200, Math.max(1, Number.isSafeInteger(options.limit) ? Number(options.limit) : 50));
  const cohorts = listEvalCohorts(store, { repositoryId: options.repositoryId, status: 'active', limit });
  const decisions: EvalCanaryDecisionView[] = [];
  let promotionsRecorded = 0;
  let rollbacksApplied = 0;
  for (const cohort of cohorts) {
    // Reuse the policy the operator last judged this cohort with, so a manual verdict and the unattended
    // sweeper never disagree about the same evidence.
    const latest = store.get('SELECT policy FROM eval_canary_decisions WHERE cohort_id=? ORDER BY rowid DESC LIMIT 1', cohort.id);
    const policy = latest ? parseJson(latest.policy) as EvalCanaryPolicy : {};
    let decision = decideAndRecordEvalCanary(store, cohort.id, policy, actor);
    if (decision.decision === 'promote' && !decision.applied_at) promotionsRecorded += 1;
    if (decision.decision === 'rollback' && !decision.applied_at) {
      decision = applyEvalCanaryDecision(store, decision.id, actor);
      rollbacksApplied += 1;
    }
    decisions.push(decision);
  }
  return { evaluated: cohorts.length, promotions_recorded: promotionsRecorded, rollbacks_applied: rollbacksApplied, decisions };
}

export class EvalCanarySweep {
  private timer: ReturnType<typeof setInterval> | null = null;
  constructor(private readonly store: Store) {}

  start(intervalMs = 30 * 60_000): this {
    if (this.timer) return this;
    const tick = () => {
      try {
        sweepEvalCanaries(this.store, { limit: 200 });
      } catch (error) {
        console.error('[eval] canary sweep failed:', error instanceof Error ? error.message : String(error));
      }
    };
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref();
    tick();
    return this;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/** Versions of one library skill currently bound to a role. Used by the loop to avoid authoring a candidate
 * for a role that would not be able to run the resulting cohort. */
export function evalRoleBoundLibraryVersions(store: Store, repositoryId: string, roleId: string, skillId: string): number[] {
  return boundLibraryVersions(roleConfiguration(store, repositoryId), roleId, skillId);
}

export function isEvalCanaryDecision(value: unknown): value is EvalCanaryDecisionValue {
  return typeof value === 'string' && (EVAL_CANARY_DECISIONS as readonly string[]).includes(value);
}

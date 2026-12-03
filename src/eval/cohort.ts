import { createHash } from 'node:crypto';
import type { Row, Store } from '../storage/database.js';
import { fail, randomId } from '../core/security.js';
import { roleConfiguration, type RoleConfiguration } from '../roles/definition.js';
import { resolveExecutionConfig } from '../storage/execution-configs.js';
import type { EvalExperienceSignals } from './experience.js';
import { evalWorkOfTask, toEvalExperienceView } from './experience.js';
import {
  EVAL_COHORT_ARMS,
  EVAL_COHORT_MAX_TRAFFIC_BPS,
  EVAL_COHORT_NAME_MAX,
  EVAL_COHORT_RATIONALE_MAX,
  EVAL_COHORT_STATUSES,
  type EvalCohortArm,
  type EvalCohortStatus,
  type EvalExperienceOutcome,
  type EvalExperienceWork,
} from './storage.js';

const nowIso = () => new Date().toISOString();
const TRAFFIC_UNITS = 10_000;

export interface EvalCohortView {
  id: string;
  repository_id: string;
  name: string;
  work: EvalExperienceWork;
  role: string;
  skill_id: string;
  control_version: number;
  candidate_version: number;
  candidate_content_hash: string | null;
  traffic_bps: number;
  status: EvalCohortStatus;
  rationale: string | null;
  created_at: string;
  created_by: string | null;
  updated_at: string;
  stopped_at: string | null;
  stop_reason: string | null;
}

export interface EvalCohortAssignmentView {
  id: string;
  cohort_id: string;
  task_id: string;
  repository_id: string;
  arm: EvalCohortArm;
  unit: string;
  skill_id: string;
  applied_version: number;
  fallback_reason: string | null;
  created_at: string;
}

export interface EvalCohortMetric {
  n: number;
  mean: number;
}

export interface EvalCohortArmReport {
  arm: EvalCohortArm;
  assignments: number;
  recorded: number;
  outcomes: Record<string, number>;
  errors: Record<string, number>;
  /** Share of recorded episodes that delivered or opened a pull request. */
  delivery_rate: number;
  /** Share of recorded episodes that failed. */
  failure_rate: number;
  metrics: Record<string, EvalCohortMetric>;
}

export interface EvalCohortReport {
  cohort: EvalCohortView;
  control: EvalCohortArmReport;
  candidate: EvalCohortArmReport;
  /** Assignments whose task has no ledger row yet; the sweep will fill them in. */
  unrecorded: number;
}

/** Numeric evidence compared across arms. Missing values are skipped, never read as zero. */
const COHORT_METRICS: (keyof EvalExperienceSignals)[] = [
  'findings',
  'inline_findings',
  'discussion_findings',
  'human_decisions',
  'resolved_comments',
  'human_updates',
  'human_comments',
  'human_reviews',
  'head_moves_after_review',
];

function toCohortView(row: Row): EvalCohortView {
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    name: String(row.name),
    work: String(row.work) as EvalExperienceWork,
    role: String(row.role),
    skill_id: String(row.skill_id),
    control_version: Number(row.control_version),
    candidate_version: Number(row.candidate_version),
    candidate_content_hash: row.candidate_content_hash == null ? null : String(row.candidate_content_hash),
    traffic_bps: Number(row.traffic_bps),
    status: String(row.status) as EvalCohortStatus,
    rationale: row.rationale == null ? null : String(row.rationale),
    created_at: String(row.created_at),
    created_by: row.created_by == null ? null : String(row.created_by),
    updated_at: String(row.updated_at),
    stopped_at: row.stopped_at == null ? null : String(row.stopped_at),
    stop_reason: row.stop_reason == null ? null : String(row.stop_reason),
  };
}

function toAssignmentView(row: Row): EvalCohortAssignmentView {
  return {
    id: String(row.id),
    cohort_id: String(row.cohort_id),
    task_id: String(row.task_id),
    repository_id: String(row.repository_id),
    arm: String(row.arm) as EvalCohortArm,
    unit: String(row.unit),
    skill_id: String(row.skill_id),
    applied_version: Number(row.applied_version),
    fallback_reason: row.fallback_reason == null ? null : String(row.fallback_reason),
    created_at: String(row.created_at),
  };
}

/**
 * Deterministic arm for one unit. The unit is the task, so the same task always lands in the same arm no
 * matter how many times role resolution runs, and hashing keeps assignment independent of task order,
 * repository activity or clock.
 */
export function evalCohortArm(cohortId: string, unit: string, trafficBps: number): EvalCohortArm {
  if (trafficBps <= 0) return 'control';
  if (trafficBps >= TRAFFIC_UNITS) return 'candidate';
  const bucket = createHash('sha256').update(cohortId + ':' + unit).digest().readUInt32BE(0) % TRAFFIC_UNITS;
  return bucket < trafficBps ? 'candidate' : 'control';
}

const READ_ONLY_KINDS = new Set(['observer', 'evaluator']);

/**
 * The versions of `skillId` the role's bundles reference in a resolved configuration. Used to reject an
 * experiment whose control arm is not the version production actually runs: otherwise both arms would be
 * the same artifact and the result would be a false negative.
 */
function roleBindingVersions(config: RoleConfiguration, role: string, skillId: string): number[] {
  const definition = config.roles.find(item => item.role_id === role);
  if (!definition) return [];
  const refs = Array.isArray(definition.skill_bundle_refs)
    ? definition.skill_bundle_refs
    : definition.skill_bundle_ref ? [definition.skill_bundle_ref] : [];
  const bundles = Array.isArray(config.skills) ? config.skills : [];
  const versions: number[] = [];
  for (const ref of refs) {
    const bundle = bundles.find((item: any) => item?.id === ref?.id && item?.revision === ref?.revision)
      ?? bundles.find((item: any) => item?.id === ref?.id);
    if (bundle?.source?.type !== 'library' || !Array.isArray(bundle.source.items)) continue;
    for (const item of bundle.source.items) {
      if (item?.skill_id === skillId) versions.push(Number(item.version));
    }
  }
  return versions;
}

/** A task may run a configuration revision frozen when it started; assignment must validate against that. */
function frozenRoleConfiguration(store: Store, task: Row): RoleConfiguration | null {
  if (!task.id) return null;
  const row = store.get('SELECT snapshot FROM task_execution_configs WHERE task_id=?', task.id);
  if (!row) return null;
  try {
    // `storeExecutionConfig` moves `roles` into a `roles_ref` blob, so the inline key is usually absent.
    // Resolve the frozen reference instead of silently falling back to the live configuration.
    const snapshot = resolveExecutionConfig(store, JSON.parse(String(row.snapshot)), ['roles']);
    const config = snapshot?.roles;
    return config && Array.isArray(config.roles) && Array.isArray(config.skills) ? config as RoleConfiguration : null;
  } catch {
    return null;
  }
}

export interface EvalCohortInput {
  repository_id?: unknown;
  name?: unknown;
  work?: unknown;
  role?: unknown;
  skill_id?: unknown;
  control_version?: unknown;
  candidate_version?: unknown;
  traffic_bps?: unknown;
  rationale?: unknown;
}

function requiredText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) fail(400, 'eval_invalid_' + field, field);
  return (value as string).trim();
}

function requiredVersion(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) fail(400, 'eval_invalid_' + field, field);
  return Number(value);
}

/**
 * Creates one experiment. Both versions must already exist as immutable console skill versions, the role
 * must be read-only, and only one active cohort may target the same repository/work/role/skill at a time.
 */
export function createEvalCohort(store: Store, input: EvalCohortInput, actor: string): EvalCohortView {
  const repositoryId = requiredText(input.repository_id, 'repository_id', 120);
  if (!store.get('SELECT 1 FROM repositories WHERE id=?', repositoryId)) fail(404, 'repository_not_found', 'repository_id');
  const name = requiredText(input.name, 'name', EVAL_COHORT_NAME_MAX);
  const work = requiredText(input.work, 'work', 40) as EvalExperienceWork;
  if (!['review', 'development', 'request', 'other'].includes(work)) fail(400, 'eval_invalid_work', 'work');
  const role = requiredText(input.role, 'role', 120);
  const config = roleConfiguration(store, repositoryId);
  const definition = config.roles.find(item => item.role_id === role);
  if (!definition) fail(400, 'eval_cohort_role_unknown', 'role', { role });
  if (!READ_ONLY_KINDS.has(definition!.kind)) {
    fail(400, 'eval_cohort_role_not_read_only', 'role', { role, kind: definition!.kind });
  }
  const skillId = requiredText(input.skill_id, 'skill_id', 120);
  const skill = store.get('SELECT latest_version FROM skills WHERE id=? AND repository_id=?', skillId, repositoryId);
  if (!skill) fail(404, 'skill_not_found', 'skill_id');
  const controlVersion = requiredVersion(input.control_version, 'control_version');
  const candidateVersion = requiredVersion(input.candidate_version, 'candidate_version');
  if (controlVersion === candidateVersion) fail(400, 'eval_cohort_same_version', 'candidate_version');
  for (const [version, field] of [[controlVersion, 'control_version'], [candidateVersion, 'candidate_version']] as const) {
    const row = store.get('SELECT content_hash FROM skill_versions WHERE skill_id=? AND version=?', skillId, version);
    if (!row) fail(404, 'skill_version_not_found', field);
  }
  const candidateHash = store.get('SELECT content_hash FROM skill_versions WHERE skill_id=? AND version=?', skillId, candidateVersion)?.content_hash;
  // Resolve the effective configuration, including built-in defaults: a project that never saved roles
  // still has a real binding, and a console skill cannot enter it unnoticed.
  const bound = roleBindingVersions(config, role, skillId);
  if (!bound.length) fail(400, 'eval_cohort_skill_not_bound', 'skill_id', { role, skill_id: skillId });
  if (bound.some(version => version !== controlVersion)) {
    fail(400, 'eval_cohort_control_mismatch', 'control_version', { bound, control_version: controlVersion });
  }
  const traffic = input.traffic_bps === undefined ? 500 : Number(input.traffic_bps);
  if (!Number.isSafeInteger(traffic) || traffic < 1 || traffic > EVAL_COHORT_MAX_TRAFFIC_BPS) {
    fail(400, 'eval_invalid_traffic_bps', 'traffic_bps', { max: EVAL_COHORT_MAX_TRAFFIC_BPS });
  }
  let rationale: string | null = null;
  if (input.rationale !== undefined && input.rationale !== null) {
    if (typeof input.rationale !== 'string' || !input.rationale.trim() || input.rationale.length > EVAL_COHORT_RATIONALE_MAX || input.rationale.includes('\0')) {
      fail(400, 'eval_invalid_rationale', 'rationale');
    }
    rationale = (input.rationale as string).trim();
  }
  if (store.get("SELECT 1 FROM eval_cohorts WHERE repository_id=? AND work=? AND role=? AND status='active'", repositoryId, work, role)) {
    fail(409, 'eval_cohort_conflict', 'role', { work, role });
  }

  const id = randomId();
  const now = nowIso();
  store.transaction(() => {
    store.run(
      `INSERT INTO eval_cohorts(id,repository_id,name,work,role,skill_id,control_version,candidate_version,
         candidate_content_hash,traffic_bps,status,rationale,created_at,created_by,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,'active',?,?,?,?)`,
      id, repositoryId, name, work, role, skillId, controlVersion, candidateVersion,
      candidateHash == null ? null : String(candidateHash), traffic, rationale, now, actor, now,
    );
    store.audit(actor, 'eval.cohort_created', `${id}:${skillId}@${controlVersion}->${candidateVersion}`, repositoryId);
  });
  return toCohortView(store.get('SELECT * FROM eval_cohorts WHERE id=?', id)!);
}

export function getEvalCohort(store: Store, id: string): EvalCohortView {
  const row = store.get('SELECT * FROM eval_cohorts WHERE id=?', id);
  if (!row) fail(404, 'eval_cohort_not_found', 'id');
  return toCohortView(row!);
}

export function listEvalCohorts(
  store: Store,
  options: { repositoryId?: string; status?: EvalCohortStatus; work?: EvalExperienceWork; role?: string; limit?: number } = {},
): EvalCohortView[] {
  const clauses: string[] = [];
  const args: string[] = [];
  if (options.repositoryId) { clauses.push('repository_id=?'); args.push(options.repositoryId); }
  if (options.status) { clauses.push('status=?'); args.push(options.status); }
  if (options.work) { clauses.push('work=?'); args.push(options.work); }
  if (options.role) { clauses.push('role=?'); args.push(options.role); }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const limit = Math.min(200, Math.max(1, Number.isSafeInteger(options.limit) ? Number(options.limit) : 50));
  return store.all(`SELECT * FROM eval_cohorts ${where} ORDER BY created_at DESC, id DESC LIMIT ?`, ...args, limit).map(toCohortView);
}

/**
 * Stops or pauses new assignments. Existing assignments keep the version they were given: a task is never
 * flipped between arms mid-flight. Restarting means creating a new cohort.
 */
export function setEvalCohortStatus(
  store: Store,
  id: string,
  status: 'paused' | 'stopped',
  actor: string,
  reason?: unknown,
): EvalCohortView {
  const cohort = getEvalCohort(store, id);
  if (cohort.status === 'stopped') fail(409, 'eval_cohort_already_stopped', 'id');
  if (!(EVAL_COHORT_STATUSES as readonly string[]).includes(status)) fail(400, 'eval_invalid_status', 'status');
  let stopReason: string | null = null;
  if (reason !== undefined && reason !== null) {
    if (typeof reason !== 'string' || reason.length > EVAL_COHORT_RATIONALE_MAX || reason.includes('\0')) fail(400, 'eval_invalid_reason', 'reason');
    stopReason = (reason as string).trim() || null;
  }
  const now = nowIso();
  store.transaction(() => {
    store.run(
      'UPDATE eval_cohorts SET status=?,updated_at=?,stopped_at=CASE WHEN ?=\'stopped\' THEN ? ELSE stopped_at END,stop_reason=coalesce(?,stop_reason) WHERE id=?',
      status, now, status, now, stopReason, id,
    );
    store.audit(actor, 'eval.cohort_' + status, id + (stopReason ? ':' + stopReason : ''), cohort.repository_id);
  });
  return getEvalCohort(store, id);
}

export interface EvalCohortAssignment {
  cohort_id: string;
  arm: EvalCohortArm;
  skill_id: string;
  applied_version: number;
  fallback_reason: string | null;
}

/**
 * The arm this task is assigned to, persisting it on first sight. A stored assignment always wins so later
 * cohort edits (traffic, pause, stop) cannot move a task that already started its run.
 */
export function assignEvalCohort(store: Store, task: Row, role: string): EvalCohortAssignment | null {
  const taskId = String(task.id);
  const repositoryId = String(task.repository_id);
  const work = evalWorkOfTask(store, task);
  const existing = store.get('SELECT * FROM eval_cohort_assignments WHERE task_id=?', taskId);
  if (existing) {
    // A task is enrolled in at most one experiment. A stored assignment is honoured for its own role and
    // work even after the cohort pauses or stops, so an in-flight task never swaps artifacts mid-run.
    const cohort = store.get('SELECT work,role,repository_id FROM eval_cohorts WHERE id=?', existing.cohort_id);
    if (!cohort || String(cohort.role) !== role || String(cohort.work) !== work || String(cohort.repository_id) !== repositoryId) return null;
    return {
      cohort_id: String(existing.cohort_id),
      arm: String(existing.arm) as EvalCohortArm,
      skill_id: String(existing.skill_id),
      applied_version: Number(existing.applied_version),
      fallback_reason: existing.fallback_reason == null ? null : String(existing.fallback_reason),
    };
  }
  const cohort = store.get(
    "SELECT * FROM eval_cohorts WHERE repository_id=? AND work=? AND role=? AND status='active' ORDER BY created_at DESC, id DESC LIMIT 1",
    repositoryId, work, role,
  );
  if (!cohort) return null;
  // Validate against the configuration this task will actually run: a frozen revision may bind a
  // different control version than the current saved configuration.
  const taskConfig = frozenRoleConfiguration(store, task) ?? roleConfiguration(store, repositoryId);
  const bound = roleBindingVersions(taskConfig, role, String(cohort.skill_id));
  if (!bound.length || bound.some(version => version !== Number(cohort.control_version))) return null;

  const cohortId = String(cohort.id), skillId = String(cohort.skill_id);
  const controlVersion = Number(cohort.control_version), candidateVersion = Number(cohort.candidate_version);
  let arm = evalCohortArm(cohortId, taskId, Number(cohort.traffic_bps));
  let applied = arm === 'candidate' ? candidateVersion : controlVersion;
  let fallback: string | null = null;
  const versionExists = () => Boolean(store.get('SELECT 1 FROM skill_versions WHERE skill_id=? AND version=?', skillId, applied));
  if (!versionExists()) {
    arm = 'control';
    applied = controlVersion;
    fallback = 'candidate_version_missing';
    if (!versionExists()) return null;
  }

  const id = randomId();
  store.transaction(() => {
    store.run(
      `INSERT INTO eval_cohort_assignments(id,cohort_id,task_id,repository_id,arm,unit,skill_id,applied_version,fallback_reason,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id) DO NOTHING`,
      id, cohortId, taskId, repositoryId, arm, taskId, skillId, applied, fallback, nowIso(),
    );
    store.audit('system', 'eval.cohort_assigned', `${cohortId}:${taskId}:${arm}`, repositoryId);
  });
  const stored = store.get('SELECT * FROM eval_cohort_assignments WHERE task_id=?', taskId);
  if (!stored) return null;
  return {
    cohort_id: String(stored.cohort_id),
    arm: String(stored.arm) as EvalCohortArm,
    skill_id: String(stored.skill_id),
    applied_version: Number(stored.applied_version),
    fallback_reason: stored.fallback_reason == null ? null : String(stored.fallback_reason),
  };
}

/**
 * Version overrides for skill bundles. Only the candidate arm overrides anything; control keeps the
 * project's own configuration exactly as it is. The override is validated against the immutable skill
 * version store before it can reach role resolution, so a missing version falls back to control instead
 * of stopping production.
 */
export function evalCohortSkillOverrides(store: Store, task: Row, role: string): Record<string, number> | undefined {
  let assignment: EvalCohortAssignment | null = null;
  try {
    assignment = assignEvalCohort(store, task, role);
  } catch {
    // Cohort routing is an optimisation of the experiment, never a reason to fail a production task.
    return undefined;
  }
  if (!assignment || assignment.arm !== 'candidate' || assignment.fallback_reason) return undefined;
  if (!store.get('SELECT 1 FROM skill_versions WHERE skill_id=? AND version=?', assignment.skill_id, assignment.applied_version)) return undefined;
  return { [assignment.skill_id]: assignment.applied_version };
}

export function listEvalCohortAssignments(
  store: Store,
  cohortId: string,
  options: { arm?: EvalCohortArm; offset?: number; limit?: number } = {},
): { assignments: EvalCohortAssignmentView[]; total: number; next_offset: number | null } {
  getEvalCohort(store, cohortId);
  if (options.arm && !(EVAL_COHORT_ARMS as readonly string[]).includes(options.arm)) fail(400, 'eval_invalid_arm', 'arm');
  const clauses = ['cohort_id=?'];
  const args: (string | number)[] = [cohortId];
  if (options.arm) { clauses.push('arm=?'); args.push(options.arm); }
  const where = 'WHERE ' + clauses.join(' AND ');
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const total = Number(store.get(`SELECT count(*) n FROM eval_cohort_assignments ${where}`, ...args)?.n ?? 0);
  const assignments = store.all(
    `SELECT * FROM eval_cohort_assignments ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    ...args, limit, offset,
  ).map(toAssignmentView);
  return { assignments, total, next_offset: offset + assignments.length < total ? offset + assignments.length : null };
}

function emptyArm(arm: EvalCohortArm): EvalCohortArmReport {
  const metrics: Record<string, EvalCohortMetric> = {};
  for (const key of COHORT_METRICS) metrics[String(key)] = { n: 0, mean: 0 };
  return { arm, assignments: 0, recorded: 0, outcomes: {}, errors: {}, delivery_rate: 0, failure_rate: 0, metrics };
}

function mean(map: Map<string, { sum: number; n: number }>, key: string): EvalCohortMetric {
  const entry = map.get(key);
  return entry && entry.n ? { n: entry.n, mean: entry.sum / entry.n } : { n: 0, mean: 0 };
}

/**
 * Compares the two arms using the experience ledger. It reports what was observed: outcomes, error codes
 * and the mean of each review signal. It does not compute a verdict — the gate owns thresholds.
 */
export function evalCohortReport(store: Store, cohortId: string): EvalCohortReport {
  const cohort = getEvalCohort(store, cohortId);
  const rows = store.all(
    `SELECT a.arm, e.* FROM eval_cohort_assignments a
     LEFT JOIN eval_experiences e ON e.task_id=a.task_id
     WHERE a.cohort_id=? ORDER BY a.created_at, a.id`,
    cohortId,
  );
  const arms: Record<EvalCohortArm, EvalCohortArmReport> = { control: emptyArm('control'), candidate: emptyArm('candidate') };
  const sums: Record<EvalCohortArm, Map<string, { sum: number; n: number }>> = {
    control: new Map(), candidate: new Map(),
  };
  let unrecorded = 0;
  for (const row of rows) {
    const arm: EvalCohortArm = String(row.arm) === 'candidate' ? 'candidate' : 'control';
    const report = arms[arm];
    report.assignments += 1;
    if (row.outcome == null) { unrecorded += 1; continue; }
    report.recorded += 1;
    const view = toEvalExperienceView(row);
    const outcome: EvalExperienceOutcome = view.outcome;
    report.outcomes[outcome] = (report.outcomes[outcome] ?? 0) + 1;
    if (view.error_code) report.errors[view.error_code] = (report.errors[view.error_code] ?? 0) + 1;
    for (const key of COHORT_METRICS) {
      const value = view.signals[key];
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      const bucket = sums[arm].get(String(key)) ?? { sum: 0, n: 0 };
      bucket.sum += value;
      bucket.n += 1;
      sums[arm].set(String(key), bucket);
    }
  }
  for (const arm of ['control', 'candidate'] as const) {
    for (const key of COHORT_METRICS) arms[arm].metrics[String(key)] = mean(sums[arm], String(key));
    const report = arms[arm];
    if (report.recorded) {
      const delivered = (report.outcomes.delivered ?? 0) + (report.outcomes.pr_opened ?? 0);
      report.delivery_rate = delivered / report.recorded;
      report.failure_rate = (report.outcomes.failed ?? 0) / report.recorded;
    }
  }
  return { cohort, control: arms.control, candidate: arms.candidate, unrecorded };
}

export function isEvalCohortStatus(value: unknown): value is EvalCohortStatus {
  return typeof value === 'string' && (EVAL_COHORT_STATUSES as readonly string[]).includes(value);
}

export function isEvalCohortArm(value: unknown): value is EvalCohortArm {
  return typeof value === 'string' && (EVAL_COHORT_ARMS as readonly string[]).includes(value);
}

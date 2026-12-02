import { createHash } from 'node:crypto';
import type { Row, Store } from '../storage/database.js';
import { fail, type Json } from '../core/security.js';

/**
 * Evaluation task bank: the fixed task set RSI candidates are judged against.
 *
 * `eval_sets` groups tasks for one repository. `eval_tasks` holds the public prompt/context plus a
 * benchmark-private `expected` payload that is never returned by list endpoints. `task_key` makes a
 * task occupy exactly one split, so the same prompt can never leak from validation into test.
 */
export const EVAL_SPLITS = ['train', 'validation', 'test'] as const;
export type EvalSplit = typeof EVAL_SPLITS[number];

export const EVAL_SOURCES = ['task_history', 'failure', 'manual'] as const;
export type EvalSource = typeof EVAL_SOURCES[number];

export const EVAL_TASK_STATUSES = ['active', 'retired'] as const;
export type EvalTaskStatus = typeof EVAL_TASK_STATUSES[number];

export const EVAL_RUN_STATUSES = ['running', 'completed', 'failed', 'cancelled'] as const;
export type EvalRunStatus = typeof EVAL_RUN_STATUSES[number];

export const EVAL_RESULT_STATUSES = ['graded', 'failure', 'error', 'not_started', 'cancelled'] as const;
export type EvalResultStatus = typeof EVAL_RESULT_STATUSES[number];

/**
 * A candidate is one proposed bundle change. `no_change` never enters evaluation, `rejected` means
 * CO-RSI's Scope guard refused at least one path, and `validated` is the only state that may be scored.
 */
export const EVAL_CANDIDATE_STATUSES = ['validated', 'rejected', 'no_change', 'promoted', 'rolled_back'] as const;
export type EvalCandidateStatus = typeof EVAL_CANDIDATE_STATUSES[number];

export const EVAL_DEFAULT_DAILY_RUNS = 20;
export const EVAL_DEFAULT_DAILY_TOKENS = 2_000_000;

/**
 * Experience ledger vocabulary.
 *
 * `work` is the kind of delivery an episode produced; `outcome` is how it ended. Only the terminal
 * task statuses below are materialised by the sweeper: a still-running episode has no outcome yet.
 */
export const EVAL_EXPERIENCE_WORK = ['review', 'development', 'request', 'other'] as const;
export type EvalExperienceWork = typeof EVAL_EXPERIENCE_WORK[number];

export const EVAL_EXPERIENCE_OUTCOMES = ['delivered', 'pr_opened', 'failed', 'cancelled', 'superseded', 'open'] as const;
export type EvalExperienceOutcome = typeof EVAL_EXPERIENCE_OUTCOMES[number];

export const EVAL_EXPERIENCE_TERMINAL_STATUSES = ['succeeded', 'completed', 'pr_opened', 'failed', 'cancelled', 'superseded'] as const;


/**
 * Online cohort experiment vocabulary.
 *
 * A cohort pins two versions of the same console skill and lets production decide which one a task runs.
 * `traffic_bps` is the candidate share in basis points, so 500 means 5%. Only read-only roles may be
 * experimented on: an experiment may change wording, never the platform's ability to write.
 */
export const EVAL_COHORT_STATUSES = ['active', 'paused', 'stopped'] as const;
export type EvalCohortStatus = typeof EVAL_COHORT_STATUSES[number];

export const EVAL_COHORT_ARMS = ['control', 'candidate'] as const;
export type EvalCohortArm = typeof EVAL_COHORT_ARMS[number];

export const EVAL_COHORT_MAX_TRAFFIC_BPS = 5_000;
export const EVAL_COHORT_NAME_MAX = 120;
export const EVAL_COHORT_RATIONALE_MAX = 2_000;

/**
 * Canary vocabulary. A cohort accumulates production evidence; a canary decision turns that evidence into
 * `promote`, `hold`, `rollback` or `insufficient`. Only `promote` and `rollback` are actionable, and only
 * after the policy has enough samples: `insufficient` is never read as a rejection.
 */
export const EVAL_CANARY_DECISIONS = ['promote', 'hold', 'rollback', 'insufficient'] as const;
export type EvalCanaryDecisionValue = typeof EVAL_CANARY_DECISIONS[number];

export const EVAL_CANARY_DEFAULT_MIN_SAMPLES = 30;

/** One authoring run moves through `running` to exactly one terminal state. */
export const EVAL_AUTHORING_STATUSES = ['running', 'succeeded', 'no_change', 'failed'] as const;
export type EvalAuthoringStatus = typeof EVAL_AUTHORING_STATUSES[number];

export const EVAL_SET_NAME_MAX = 120;
export const EVAL_SET_DESCRIPTION_MAX = 2_000;
export const EVAL_TASK_TITLE_MAX = 200;
export const EVAL_TASK_PROMPT_MAX = 60_000;
export const EVAL_TASK_CONTEXT_MAX_BYTES = 256 * 1024;
export const EVAL_TASK_EXPECTED_MAX_BYTES = 256 * 1024;
export const EVAL_TASK_TAGS_MAX = 20;
export const EVAL_TASK_TAG_MAX = 40;
export const EVAL_TASK_PATHS_MAX = 32;
export const EVAL_TASK_PATH_MAX = 400;
export const EVAL_TASK_VERIFY_MAX = 16;
export const EVAL_TASK_COMMAND_MAX = 2_000;
export const EVAL_TASK_CHECK_NAME_MAX = 100;
export const EVAL_TASK_CHECK_TIMEOUT_MAX = 1_800;
/** A run's bundle is the role under test: `AGENTS.md` plus skill files. */
export const EVAL_BUNDLE_MAX_FILES = 2_000;
export const EVAL_BUNDLE_MAX_BYTES = 8 * 1024 * 1024;
export const EVAL_BUNDLE_FILE_MAX_BYTES = 1024 * 1024;

export interface EvalSetSummary {
  id: string;
  repository_id: string;
  name: string;
  description: string;
  created_at: string;
  created_by: string | null;
  task_counts: Record<EvalSplit, number>;
}

/** Public task shape: `expected` is deliberately absent so list/detail cannot leak answers. */
export interface EvalTaskSummary {
  id: string;
  set_id: string;
  repository_id: string;
  split: EvalSplit;
  title: string;
  prompt: string;
  context: Json;
  /**
   * Where the agent may change files. CO-RSI's Scope and the grader both enforce this, so an empty
   * list means "no change is acceptable", never "anything goes".
   */
  allowed_paths: string[];
  /** Commands the benchmark runs itself; the agent's own claim is never a score. */
  verify: EvalVerify[];
  source: EvalSource;
  source_ref: string | null;
  tags: string[];
  status: EvalTaskStatus;
  created_at: string;
  created_by: string | null;
}

export interface EvalVerify {
  name: string;
  command: string;
  timeout: number;
}

/** Detail view used by the evaluation runner (PR3), never by the public list endpoints. */
export interface EvalTaskDetail extends EvalTaskSummary {
  expected: Json;
}

export function evalStorage(store: Store): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS eval_sets(
      id TEXT PRIMARY KEY,
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      created_by TEXT
    );
    CREATE INDEX IF NOT EXISTS eval_sets_repository ON eval_sets(repository_id);
    CREATE TABLE IF NOT EXISTS eval_tasks(
      id TEXT PRIMARY KEY,
      set_id TEXT NOT NULL REFERENCES eval_sets(id) ON DELETE CASCADE,
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      split TEXT NOT NULL CHECK(split IN ('train','validation','test')),
      task_key TEXT NOT NULL,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      context TEXT NOT NULL DEFAULT '{}',
      expected TEXT NOT NULL DEFAULT '{}',
      source TEXT NOT NULL CHECK(source IN ('task_history','failure','manual')),
      source_ref TEXT,
      tags TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','retired')),
      created_at TEXT NOT NULL,
      created_by TEXT,
      UNIQUE(set_id, task_key)
    );
    CREATE INDEX IF NOT EXISTS eval_tasks_set_split ON eval_tasks(set_id, split, status);
    CREATE INDEX IF NOT EXISTS eval_tasks_repository ON eval_tasks(repository_id, status);
    CREATE TABLE IF NOT EXISTS eval_runs(
      id TEXT PRIMARY KEY,
      set_id TEXT NOT NULL REFERENCES eval_sets(id) ON DELETE CASCADE,
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      split TEXT NOT NULL CHECK(split IN ('train','validation','test')),
      target TEXT NOT NULL DEFAULT '{}',
      planned_tasks TEXT,
      status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','completed','failed','cancelled')),
      rsi_run_id TEXT,
      runtime_id TEXT,
      candidate_id TEXT,
      failure_reason TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      created_by TEXT
    );
    CREATE INDEX IF NOT EXISTS eval_runs_set ON eval_runs(set_id, created_at);
    CREATE INDEX IF NOT EXISTS eval_runs_repository ON eval_runs(repository_id, created_at);
    CREATE TABLE IF NOT EXISTS eval_results(
      run_id TEXT NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES eval_tasks(id) ON DELETE CASCADE,
      repetition INTEGER NOT NULL DEFAULT 0,
      split TEXT NOT NULL CHECK(split IN ('train','validation','test')),
      status TEXT NOT NULL CHECK(status IN ('graded','failure','error','not_started','cancelled')),
      scores TEXT NOT NULL DEFAULT '{}',
      failures TEXT NOT NULL DEFAULT '[]',
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      PRIMARY KEY(run_id, task_id, repetition)
    );
    CREATE TABLE IF NOT EXISTS eval_usage(
      run_id TEXT NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES eval_tasks(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cost REAL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS eval_usage_run ON eval_usage(run_id);
    CREATE TABLE IF NOT EXISTS eval_budgets(
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      day INTEGER NOT NULL,
      runs INTEGER NOT NULL DEFAULT 0,
      tokens INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(repository_id, day)
    );
    CREATE TABLE IF NOT EXISTS eval_candidates(
      id TEXT PRIMARY KEY,
      set_id TEXT NOT NULL REFERENCES eval_sets(id) ON DELETE CASCADE,
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      skill_id TEXT,
      parent_version INTEGER NOT NULL,
      candidate_version INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('validated','rejected','no_change','promoted','rolled_back')),
      scope TEXT NOT NULL DEFAULT '{}',
      changes TEXT NOT NULL DEFAULT '[]',
      violations TEXT NOT NULL DEFAULT '[]',
      rationale TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT
    );
    CREATE INDEX IF NOT EXISTS eval_candidates_set ON eval_candidates(set_id, created_at);
    CREATE INDEX IF NOT EXISTS eval_candidates_repository ON eval_candidates(repository_id, status);
    CREATE TABLE IF NOT EXISTS eval_gate_decisions(
      id TEXT PRIMARY KEY,
      candidate_id TEXT NOT NULL REFERENCES eval_candidates(id) ON DELETE CASCADE,
      parent_run_id TEXT NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
      candidate_run_id TEXT NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
      decision TEXT NOT NULL CHECK(decision IN ('promoted','rejected','insufficient')),
      reasons TEXT NOT NULL DEFAULT '[]',
      metrics TEXT NOT NULL DEFAULT '{}',
      noise_band REAL NOT NULL DEFAULT 0,
      noise_band_source TEXT NOT NULL DEFAULT 'default',
      noise_band_run_a TEXT,
      noise_band_run_b TEXT,
      artifact_hash TEXT,
      promoted_version INTEGER,
      created_at TEXT NOT NULL,
      created_by TEXT
    );
    CREATE INDEX IF NOT EXISTS eval_gate_decisions_candidate ON eval_gate_decisions(candidate_id, created_at);
    CREATE TABLE IF NOT EXISTS eval_experiences(
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
      run_id TEXT,
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      work TEXT NOT NULL CHECK(work IN ('review','development','request','other')),
      role TEXT,
      model TEXT,
      harness TEXT,
      subject_kind TEXT,
      subject_number INTEGER,
      head_sha TEXT,
      outcome TEXT NOT NULL CHECK(outcome IN ('delivered','pr_opened','failed','cancelled','superseded','open')),
      status TEXT NOT NULL,
      error_code TEXT,
      artifacts TEXT NOT NULL DEFAULT '{}',
      signals TEXT NOT NULL DEFAULT '{}',
      evidence TEXT NOT NULL DEFAULT '[]',
      started_at TEXT,
      ended_at TEXT,
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS eval_experiences_repository ON eval_experiences(repository_id, recorded_at);
    CREATE INDEX IF NOT EXISTS eval_experiences_recorded ON eval_experiences(recorded_at, repository_id);
    CREATE INDEX IF NOT EXISTS eval_experiences_work ON eval_experiences(repository_id, work, outcome);
    CREATE INDEX IF NOT EXISTS eval_experiences_role ON eval_experiences(repository_id, role, outcome);
    CREATE TABLE IF NOT EXISTS eval_cohorts(
      id TEXT PRIMARY KEY,
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      work TEXT NOT NULL CHECK(work IN ('review','development','request','other')),
      role TEXT NOT NULL,
      skill_id TEXT NOT NULL,
      control_version INTEGER NOT NULL,
      candidate_version INTEGER NOT NULL,
      candidate_content_hash TEXT,
      traffic_bps INTEGER NOT NULL DEFAULT 0 CHECK(traffic_bps BETWEEN 0 AND 5000),
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','stopped')),
      rationale TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT,
      updated_at TEXT NOT NULL,
      stopped_at TEXT,
      stop_reason TEXT
    );
    DROP INDEX IF EXISTS eval_cohorts_active_scope;
    CREATE UNIQUE INDEX IF NOT EXISTS eval_cohorts_active_scope
      ON eval_cohorts(repository_id, work, role) WHERE status='active';
    CREATE INDEX IF NOT EXISTS eval_cohorts_repository ON eval_cohorts(repository_id, created_at);
    CREATE TABLE IF NOT EXISTS eval_cohort_assignments(
      id TEXT PRIMARY KEY,
      cohort_id TEXT NOT NULL REFERENCES eval_cohorts(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      arm TEXT NOT NULL CHECK(arm IN ('control','candidate')),
      unit TEXT NOT NULL,
      skill_id TEXT NOT NULL,
      applied_version INTEGER NOT NULL,
      fallback_reason TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS eval_cohort_assignments_cohort ON eval_cohort_assignments(cohort_id, created_at);
    CREATE INDEX IF NOT EXISTS eval_cohort_assignments_task ON eval_cohort_assignments(task_id);
    CREATE TABLE IF NOT EXISTS eval_canary_decisions(
      id TEXT PRIMARY KEY,
      cohort_id TEXT NOT NULL REFERENCES eval_cohorts(id) ON DELETE CASCADE,
      decision TEXT NOT NULL CHECK(decision IN ('promote','hold','rollback','insufficient')),
      reasons TEXT NOT NULL DEFAULT '[]',
      policy TEXT NOT NULL DEFAULT '{}',
      primary_metric TEXT NOT NULL DEFAULT '{}',
      evidence TEXT NOT NULL DEFAULT '{}',
      evidence_hash TEXT NOT NULL,
      required_delta REAL NOT NULL DEFAULT 0,
      applied_action TEXT,
      applied_at TEXT,
      applied_version INTEGER,
      applied_config_revision INTEGER,
      created_at TEXT NOT NULL,
      created_by TEXT
    );
    CREATE INDEX IF NOT EXISTS eval_canary_decisions_cohort ON eval_canary_decisions(cohort_id, created_at);
    CREATE TABLE IF NOT EXISTS eval_authoring_runs(
      id TEXT PRIMARY KEY,
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
      work TEXT NOT NULL,
      role TEXT NOT NULL,
      signature TEXT,
      cluster_key TEXT NOT NULL,
      evidence TEXT NOT NULL DEFAULT '{}',
      parent_version INTEGER NOT NULL,
      candidate_version INTEGER,
      status TEXT NOT NULL CHECK(status IN ('running','succeeded','no_change','failed')),
      model_id TEXT,
      model_name TEXT,
      rationale TEXT,
      files TEXT NOT NULL DEFAULT '[]',
      error_code TEXT,
      cohort_id TEXT REFERENCES eval_cohorts(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      created_by TEXT
    );
    CREATE INDEX IF NOT EXISTS eval_authoring_runs_skill ON eval_authoring_runs(repository_id, skill_id, created_at);
    CREATE INDEX IF NOT EXISTS eval_authoring_runs_status ON eval_authoring_runs(status, created_at);
    CREATE INDEX IF NOT EXISTS tasks_updated ON tasks(updated_at, id);
  `);
  // Additive migrations for databases created by an earlier evaluation module.
  addColumns(store, 'eval_tasks', {
    allowed_paths: "TEXT NOT NULL DEFAULT '[]'",
    verify: "TEXT NOT NULL DEFAULT '[]'",
  });
  addColumns(store, 'eval_runs', {
    planned_tasks: 'TEXT',
    rsi_run_id: 'TEXT',
    runtime_id: 'TEXT',
    candidate_id: 'TEXT',
    failure_reason: 'TEXT',
  });
}

function addColumns(store: Store, table: string, columns: Record<string, string>): void {
  const existing = new Set(store.all(`PRAGMA table_info(${table})`).map(row => String(row.name)));
  for (const [name, declaration] of Object.entries(columns)) {
    if (!existing.has(name)) store.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${declaration}`);
  }
}

export function parseEvalSplit(value: unknown): EvalSplit {
  if (typeof value !== 'string' || !(EVAL_SPLITS as readonly string[]).includes(value)) fail(400, 'eval_invalid_split', 'split');
  return value as EvalSplit;
}

export function parseEvalSource(value: unknown): EvalSource {
  if (typeof value !== 'string' || !(EVAL_SOURCES as readonly string[]).includes(value)) fail(400, 'eval_invalid_source', 'source');
  return value as EvalSource;
}

export function evalText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) fail(400, 'eval_invalid_' + field, field);
  return value as string;
}

export function evalJsonObject(value: unknown, field: string, maxBytes: number): Json {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) fail(400, 'eval_invalid_' + field, field);
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    fail(400, 'eval_invalid_' + field, field);
  }
  if (Buffer.byteLength(serialized!) > maxBytes) fail(400, 'eval_invalid_' + field, field);
  return value as Json;
}

/** Reject a path that could escape the workspace or name a device. */
export function isCanonicalBundlePath(path: string): boolean {
  if (!path || path.length > EVAL_TASK_PATH_MAX || path.includes('\0') || path.includes('\\')) return false;
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return false;
  const segments = path.split('/');
  return segments.every(segment => segment !== '' && segment !== '.' && segment !== '..');
}

export function evalAllowedPaths(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > EVAL_TASK_PATHS_MAX) fail(400, 'eval_invalid_allowed_paths', 'allowed_paths');
  const seen = new Set<string>();
  for (const item of value as unknown[]) {
    if (typeof item !== 'string' || !isCanonicalBundlePath(item)) fail(400, 'eval_invalid_allowed_paths', 'allowed_paths');
    seen.add(item as string);
  }
  return [...seen];
}

export function evalVerify(value: unknown): EvalVerify[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > EVAL_TASK_VERIFY_MAX) fail(400, 'eval_invalid_verify', 'verify');
  const result: EvalVerify[] = [];
  const names = new Set<string>();
  for (const entry of value as unknown[]) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail(400, 'eval_invalid_verify', 'verify');
    const item = entry as Record<string, unknown>;
    if (Object.keys(item).some(key => !['name', 'command', 'timeout'].includes(key))) fail(400, 'eval_invalid_verify', 'verify');
    const name = evalText(item.name, 'check_name', EVAL_TASK_CHECK_NAME_MAX).trim();
    if (names.has(name)) fail(400, 'eval_invalid_verify', 'verify');
    const command = evalText(item.command, 'command', EVAL_TASK_COMMAND_MAX);
    const timeout = item.timeout === undefined ? 300 : item.timeout;
    if (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > EVAL_TASK_CHECK_TIMEOUT_MAX) {
      fail(400, 'eval_invalid_verify', 'verify');
    }
    names.add(name);
    result.push({ name, command, timeout: timeout as number });
  }
  return result;
}

export function evalTags(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > EVAL_TASK_TAGS_MAX) fail(400, 'eval_invalid_tags', 'tags');
  const seen = new Set<string>();
  for (const raw of value as unknown[]) {
    if (typeof raw !== 'string' || !raw.trim() || raw.length > EVAL_TASK_TAG_MAX || raw.includes('\0')) fail(400, 'eval_invalid_tags', 'tags');
    seen.add((raw as string).trim());
  }
  return [...seen];
}

/**
 * Stable identity for deduplication. Always keyed on the prompt itself, never on the source reference:
 * the same prompt imported from history and typed by hand must collide inside one set, otherwise the same
 * question could be filed in both `validation` and `test` and leak the answer between splits. `source_ref`
 * stays on the row for provenance only.
 */
export function evalTaskKey(prompt: string): string {
  return 'prompt:' + createHash('sha256').update(prompt.trim().replace(/\r\n/g, '\n')).digest('hex');
}

function parseJsonColumn(value: unknown): Json {
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseTagColumn(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((tag): tag is string => typeof tag === 'string') : [];
  } catch {
    return [];
  }
}

function parseArrayColumn<T>(value: unknown, accept: (item: unknown) => item is T): T[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter(accept) : [];
  } catch {
    return [];
  }
}

const isPath = (item: unknown): item is string => typeof item === 'string' && isCanonicalBundlePath(item);
const isVerify = (item: unknown): item is EvalVerify => {
  if (!item || typeof item !== 'object') return false;
  const row = item as Record<string, unknown>;
  return typeof row.name === 'string' && typeof row.command === 'string' && typeof row.timeout === 'number';
};

export function toEvalTaskSummary(row: Row): EvalTaskSummary {
  return {
    id: String(row.id),
    set_id: String(row.set_id),
    repository_id: String(row.repository_id),
    split: String(row.split) as EvalSplit,
    title: String(row.title),
    prompt: String(row.prompt),
    context: parseJsonColumn(row.context),
    allowed_paths: parseArrayColumn(row.allowed_paths, isPath),
    verify: parseArrayColumn(row.verify, isVerify),
    source: String(row.source) as EvalSource,
    source_ref: row.source_ref == null ? null : String(row.source_ref),
    tags: parseTagColumn(row.tags),
    status: String(row.status) as EvalTaskStatus,
    created_at: String(row.created_at),
    created_by: row.created_by == null ? null : String(row.created_by),
  };
}

export function toEvalTaskDetail(row: Row): EvalTaskDetail {
  return { ...toEvalTaskSummary(row), expected: parseJsonColumn(row.expected) };
}

export function toEvalSetSummary(store: Store, row: Row): EvalSetSummary {
  const counts: Record<EvalSplit, number> = { train: 0, validation: 0, test: 0 };
  for (const item of store.all('SELECT split, count(*) n FROM eval_tasks WHERE set_id=? AND status=\'active\' GROUP BY split', row.id)) {
    if ((EVAL_SPLITS as readonly string[]).includes(String(item.split))) counts[String(item.split) as EvalSplit] = Number(item.n);
  }
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    name: String(row.name),
    description: String(row.description ?? ''),
    created_at: String(row.created_at),
    created_by: row.created_by == null ? null : String(row.created_by),
    task_counts: counts,
  };
}

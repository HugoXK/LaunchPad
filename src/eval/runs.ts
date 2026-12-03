import type { Row, Store } from '../storage/database.js';
import { fail, randomId, type Json } from '../core/security.js';
import {
  EVAL_BUNDLE_FILE_MAX_BYTES,
  EVAL_BUNDLE_MAX_BYTES,
  EVAL_BUNDLE_MAX_FILES,
  EVAL_DEFAULT_DAILY_RUNS,
  EVAL_DEFAULT_DAILY_TOKENS,
  EVAL_RESULT_STATUSES,
  evalJsonObject,
  isCanonicalBundlePath,
  parseEvalSplit,
  type EvalResultStatus,
  type EvalRunStatus,
  type EvalSplit,
} from './storage.js';

const nowIso = () => new Date().toISOString();
const dayOf = (iso: string) => Math.floor(Date.parse(iso) / 86_400_000);

export const EVAL_DEFAULT_SCOPE = {
  editable: ['AGENTS.md', 'skills/**'],
  readonly: [],
  no_access: ['components.yaml', '.git/**', 'node_modules/**'],
} as const;

export interface EvalScope {
  editable: string[];
  readonly: string[];
  no_access: string[];
}

/**
 * The artifact under test: the role bundle CO-RSI snapshots, plus the Scope rules it may change.
 * Storing the content (not a host path) keeps the run reproducible and lets the sidecar materialize
 * it inside a throwaway directory the control plane owns.
 */
export interface EvalRunTarget {
  files: Record<string, string>;
  scope: EvalScope;
}

export interface EvalBudgetLimits {
  runs: number;
  tokens: number;
}

export interface EvalRunView {
  id: string;
  set_id: string;
  repository_id: string;
  split: EvalSplit;
  target: EvalRunTarget;
  status: EvalRunStatus;
  /** Task ids frozen when the run was created; later bank edits cannot change this run's denominator. */
  planned_task_ids: string[];
  /** CO-RSI run id, recorded when the sidecar commits its recipe. */
  rsi_run_id: string | null;
  /**
   * CO-RSI's prepared benchmark identity (task content, private answers and grader). Two runs only
   * compare when this matches; the kernel computes it, LaunchPad never re-derives it.
   */
  runtime_id: string | null;
  /** Why a failed run failed, e.g. the sidecar's stderr tail. Never a score. */
  failure_reason: string | null;
  created_at: string;
  completed_at: string | null;
  created_by: string | null;
}

export interface EvalResultView {
  task_id: string;
  repetition: number;
  split: EvalSplit;
  status: EvalResultStatus;
  scores: Json;
  failures: string[];
  duration_ms: number;
  created_at: string;
}

export interface EvalRunSummary {
  planned: number;
  graded: number;
  failure_scored: number;
  errors: number;
  cancelled: number;
  not_started: number;
  complete: boolean;
  valid: number;
  coverage: number;
  metrics: { correct: number | null; tokens: number | null };
  runtime_id: string | null;
}

const budgetKey = (repositoryId: string) => 'eval_budget:' + repositoryId;

function nonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail(400, 'eval_invalid_' + field, field);
  return value as number;
}

function parseResultStatus(value: unknown): EvalResultStatus {
  if (typeof value !== 'string' || !(EVAL_RESULT_STATUSES as readonly string[]).includes(value)) fail(400, 'eval_invalid_result_status', 'status');
  return value as EvalResultStatus;
}

function resultTokens(scores: unknown): number {
  if (typeof scores !== 'string') return 0;
  try {
    const parsed = JSON.parse(scores);
    const tokens = Number(parsed?.tokens);
    return Number.isFinite(tokens) && tokens > 0 ? Math.trunc(tokens) : 0;
  } catch {
    return 0;
  }
}

function scopeRules(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 64) fail(400, 'eval_invalid_target', field);
  const rules: string[] = [];
  for (const item of value as unknown[]) {
    // Scope rules are the same canonical relative patterns the bundle paths use.
    if (typeof item !== 'string' || !isCanonicalBundlePath(item.replace(/\*+/g, 'x'))) {
      fail(400, 'eval_invalid_target', field);
    }
    rules.push(item as string);
  }
  return rules;
}

/** Validate the frozen bundle a run is about to measure. */
export function evalRunTarget(value: unknown): EvalRunTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'eval_invalid_target', 'target');
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !['files', 'scope'].includes(key))) fail(400, 'eval_invalid_target', 'target');
  const files = input.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) fail(400, 'eval_invalid_target', 'target.files');
  const entries = Object.entries(files as Record<string, unknown>);
  if (!entries.length || entries.length > EVAL_BUNDLE_MAX_FILES) fail(400, 'eval_invalid_target', 'target.files');
  let total = 0;
  const bundle: Record<string, string> = {};
  for (const [path, content] of entries) {
    if (!isCanonicalBundlePath(path) || typeof content !== 'string') fail(400, 'eval_invalid_target', 'target.files');
    const text = content as string;
    const bytes = Buffer.byteLength(text);
    if (bytes > EVAL_BUNDLE_FILE_MAX_BYTES) fail(400, 'eval_invalid_target', 'target.files');
    total += bytes;
    bundle[path] = text;
  }
  if (total > EVAL_BUNDLE_MAX_BYTES) fail(400, 'eval_invalid_target', 'target.files');
  // The harness reads its instructions from this file; a bundle without it cannot run.
  if (!Object.hasOwn(bundle, 'AGENTS.md') || !(bundle['AGENTS.md'] ?? '').trim()) fail(400, 'eval_target_missing_agents', 'target.files');
  const rawScope = input.scope;
  if (rawScope !== undefined && (typeof rawScope !== 'object' || rawScope === null || Array.isArray(rawScope))) {
    fail(400, 'eval_invalid_target', 'target.scope');
  }
  const scopeInput = (rawScope ?? {}) as Record<string, unknown>;
  if (Object.keys(scopeInput).some(key => !['editable', 'readonly', 'no_access'].includes(key))) fail(400, 'eval_invalid_target', 'target.scope');
  const scope: EvalScope = {
    editable: scopeRules(scopeInput.editable ?? EVAL_DEFAULT_SCOPE.editable, 'target.scope.editable'),
    readonly: scopeRules(scopeInput.readonly, 'target.scope.readonly'),
    no_access: scopeRules(scopeInput.no_access ?? EVAL_DEFAULT_SCOPE.no_access, 'target.scope.no_access'),
  };
  if (!scope.editable.length) fail(400, 'eval_invalid_target', 'target.scope.editable');
  return { files: bundle, scope };
}

export function evalBudgetLimits(store: Store, repositoryId: string): EvalBudgetLimits {
  if (!store.get('SELECT 1 FROM repositories WHERE id=?', repositoryId)) fail(404, 'repository_not_found', 'repository_id');
  const raw = store.get('SELECT value FROM settings WHERE key=?', budgetKey(repositoryId))?.value;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      const runs = Number(parsed?.runs), tokens = Number(parsed?.tokens);
      if (Number.isSafeInteger(runs) && runs >= 0 && Number.isSafeInteger(tokens) && tokens >= 0) return { runs, tokens };
    } catch { /* fall back to defaults */ }
  }
  return { runs: EVAL_DEFAULT_DAILY_RUNS, tokens: EVAL_DEFAULT_DAILY_TOKENS };
}

export function setEvalBudgetLimits(
  store: Store,
  repositoryId: string,
  input: { runs?: unknown; tokens?: unknown },
  actor: string,
): EvalBudgetLimits {
  if (!store.get('SELECT 1 FROM repositories WHERE id=?', repositoryId)) fail(404, 'repository_not_found', 'repository_id');
  const limits = { runs: nonNegativeInt(input.runs, 'runs'), tokens: nonNegativeInt(input.tokens, 'tokens') };
  store.transaction(() => {
    store.run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', budgetKey(repositoryId), JSON.stringify(limits));
    store.audit(actor, 'eval.budget_updated', JSON.stringify(limits), repositoryId);
  });
  return limits;
}

/**
 * Reads the frozen task snapshot. Runs store bare ids; the task content identity lives in CO-RSI's
 * `runtime_id`, so LaunchPad does not keep a second content fingerprint of its own.
 */
function plannedTaskIds(row: Row): string[] {
  let parsed: unknown;
  try { parsed = JSON.parse(String(row.planned_tasks ?? '[]')); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const ids: string[] = [];
  for (const item of parsed) {
    if (typeof item === 'string') { ids.push(item); continue; }
    // A run planned by an earlier version stored `{id, hash}`; keep its ids readable.
    if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') ids.push((item as { id: string }).id);
  }
  return ids;
}

function parseTargetColumn(value: unknown): EvalRunTarget {
  if (typeof value !== 'string') return { files: {}, scope: { editable: [], readonly: [], no_access: [] } };
  try {
    const parsed = JSON.parse(value);
    const files = parsed?.files;
    const scope = parsed?.scope;
    return {
      files: files && typeof files === 'object' && !Array.isArray(files) ? files : {},
      scope: {
        editable: Array.isArray(scope?.editable) ? scope.editable : [],
        readonly: Array.isArray(scope?.readonly) ? scope.readonly : [],
        no_access: Array.isArray(scope?.no_access) ? scope.no_access : [],
      },
    };
  } catch {
    return { files: {}, scope: { editable: [], readonly: [], no_access: [] } };
  }
}

export function toEvalRunView(row: Row): EvalRunView {
  return {
    id: String(row.id),
    set_id: String(row.set_id),
    repository_id: String(row.repository_id),
    split: String(row.split) as EvalSplit,
    target: parseTargetColumn(row.target),
    status: String(row.status) as EvalRunStatus,
    planned_task_ids: plannedTaskIds(row),
    rsi_run_id: row.rsi_run_id == null ? null : String(row.rsi_run_id),
    runtime_id: row.runtime_id == null ? null : String(row.runtime_id),
    failure_reason: row.failure_reason == null ? null : String(row.failure_reason),
    created_at: String(row.created_at),
    completed_at: row.completed_at == null ? null : String(row.completed_at),
    created_by: row.created_by == null ? null : String(row.created_by),
  };
}

export function toEvalResultView(row: Row): EvalResultView {
  let scores: Json = {}, failures: string[] = [];
  try { const parsed = JSON.parse(String(row.scores)); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) scores = parsed; } catch { /* empty */ }
  try { const parsed = JSON.parse(String(row.failures)); if (Array.isArray(parsed)) failures = parsed.filter((item): item is string => typeof item === 'string'); } catch { /* empty */ }
  return {
    task_id: String(row.task_id),
    repetition: Number(row.repetition),
    split: String(row.split) as EvalSplit,
    status: String(row.status) as EvalResultStatus,
    scores,
    failures,
    duration_ms: Number(row.duration_ms ?? 0),
    created_at: String(row.created_at),
  };
}

export function createEvalRun(
  store: Store,
  input: { set_id?: unknown; split?: unknown; target?: unknown },
  actor: string,
): { run: EvalRunView; summary: EvalRunSummary } {
  if (typeof input.set_id !== 'string' || !input.set_id) fail(400, 'eval_invalid_set_id', 'set_id');
  const setId = input.set_id as string;
  const set = store.get('SELECT * FROM eval_sets WHERE id=?', setId);
  if (!set) fail(404, 'eval_set_not_found', 'set_id');
  const split = parseEvalSplit(input.split ?? 'validation');
  const target = evalRunTarget(input.target);
  return store.transaction(() => {
    const repositoryId = String(set!.repository_id);
    const createdAt = nowIso();
    const day = dayOf(createdAt), limits = evalBudgetLimits(store, repositoryId);
    const used = store.get('SELECT runs FROM eval_budgets WHERE repository_id=? AND day=?', repositoryId, day);
    if (Number(used?.runs ?? 0) + 1 > limits.runs) fail(429, 'eval_budget_exhausted', 'runs', { limit: limits.runs });
    store.run('INSERT INTO eval_budgets(repository_id,day,runs,tokens) VALUES(?,?,1,0) ON CONFLICT(repository_id,day) DO UPDATE SET runs=runs+1', repositoryId, day);
    const plannedTasks = store.all(
      "SELECT id FROM eval_tasks WHERE set_id=? AND split=? AND status='active' ORDER BY id",
      setId, split,
    ).map(row => String(row.id));
    if (!plannedTasks.length) fail(409, 'eval_run_no_tasks', 'split');
    const id = randomId();
    store.run(
      'INSERT INTO eval_runs(id,set_id,repository_id,split,target,planned_tasks,status,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?)',
      id, String(set!.id), repositoryId, split, JSON.stringify(target), JSON.stringify(plannedTasks), 'running', createdAt, actor,
    );
    store.audit(actor, 'eval.run_created', id, repositoryId);
    return getEvalRun(store, id);
  });
}

export interface EvalUsageSummary {
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cost: number;
}

export function getEvalRun(store: Store, id: string): {
  run: EvalRunView;
  summary: EvalRunSummary;
  results: EvalResultView[];
  usage: EvalUsageSummary;
} {
  const row = store.get('SELECT * FROM eval_runs WHERE id=?', id);
  if (!row) fail(404, 'eval_run_not_found', 'id');
  const run = toEvalRunView(row!);
  const results = store.all('SELECT * FROM eval_results WHERE run_id=? ORDER BY task_id, repetition', id).map(toEvalResultView);
  const totals = store.get(
    'SELECT count(*) calls, coalesce(sum(input_tokens),0) input_tokens, coalesce(sum(output_tokens),0) output_tokens, coalesce(sum(cost),0) cost FROM eval_usage WHERE run_id=?',
    id,
  );
  return {
    run,
    summary: evalRunSummary(store, run),
    results,
    usage: {
      calls: Number(totals?.calls ?? 0),
      input_tokens: Number(totals?.input_tokens ?? 0),
      output_tokens: Number(totals?.output_tokens ?? 0),
      cost: Number(totals?.cost ?? 0),
    },
  };
}

export function evalRunSummary(store: Store, run: EvalRunView): EvalRunSummary {
  // New runs carry the task ids they planned, so retiring or adding a task afterwards cannot rewrite this
  // report. Older rows without a snapshot fall back to the live bank once.
  const plannedIds = run.planned_task_ids.length
    ? run.planned_task_ids
    : store.all("SELECT id FROM eval_tasks WHERE set_id=? AND split=? AND status='active'", run.set_id, run.split)
      .map(row => String(row.id));
  const plannedSet = new Set(plannedIds);
  const planned = plannedIds.length;
  const rows = store.all('SELECT task_id, status, scores FROM eval_results WHERE run_id=? AND repetition=0', run.id)
    .filter(row => plannedSet.has(String(row.task_id)));
  const graded = rows.filter(row => row.status === 'graded');
  const failureScored = rows.filter(row => row.status === 'failure').length;
  const errors = rows.filter(row => row.status === 'error').length;
  const cancelled = rows.filter(row => row.status === 'cancelled').length;
  const touched = graded.length + failureScored + errors + cancelled;
  // CO-RSI scores every planned item: an item that never graded carries a failure score of zero and
  // still sits in the denominator. Averaging only the graded rows would reward a run for crashing
  // early, so keep the planned denominator and let `coverage` show how much actually ran.
  const scored = rows.filter(row => typeof safeParse(row.scores)?.correct === 'number');
  const correct = scored.length
    ? rows.reduce((sum, row) => sum + (Number(safeParse(row.scores)?.correct) || 0), 0) / planned
    : null;
  const tokens = scored.length
    ? rows.reduce((sum, row) => sum + resultTokens(row.scores), 0) / planned
    : null;
  return {
    planned,
    graded: graded.length,
    failure_scored: failureScored,
    errors,
    cancelled,
    not_started: Math.max(0, planned - touched),
    complete: touched >= planned,
    valid: graded.length,
    coverage: planned ? Number((graded.length / planned).toFixed(6)) : 0,
    metrics: {
      correct: correct === null ? null : Number(correct.toFixed(6)),
      tokens: tokens === null ? null : Math.round(tokens),
    },
    runtime_id: run.runtime_id,
  };
}

function safeParse(value: unknown): any {
  if (typeof value !== 'string') return {};
  try { return JSON.parse(value); } catch { return {}; }
}

export function listEvalRuns(
  store: Store,
  options: { setId?: string; repositoryId?: string; offset?: number; limit?: number } = {},
): { runs: EvalRunView[]; total: number; next_offset: number | null } {
  if (options.setId && !store.get('SELECT 1 FROM eval_sets WHERE id=?', options.setId)) fail(404, 'eval_set_not_found', 'set_id');
  if (options.repositoryId && !store.get('SELECT 1 FROM repositories WHERE id=?', options.repositoryId)) fail(404, 'repository_not_found', 'repository_id');
  const clauses: string[] = [];
  const args: any[] = [];
  if (options.setId) { clauses.push('set_id=?'); args.push(options.setId); }
  if (options.repositoryId) { clauses.push('repository_id=?'); args.push(options.repositoryId); }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const total = Number(store.get(`SELECT count(*) n FROM eval_runs ${where}`, ...args)?.n ?? 0);
  const runs = store.all(`SELECT * FROM eval_runs ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, ...args, limit, offset).map(toEvalRunView);
  return { runs, total, next_offset: offset + runs.length < total ? offset + runs.length : null };
}

/**
 * Records one scored task. Retries are idempotent: the same (run, task, repetition) overwrites its
 * previous row, and only the token delta is charged against the run's budget day.
 */
export function recordEvalResult(
  store: Store,
  runId: string,
  input: {
    task_id?: unknown;
    repetition?: unknown;
    status?: unknown;
    scores?: unknown;
    failures?: unknown;
    duration_ms?: unknown;
  },
): EvalResultView {
  const runRow = store.get('SELECT * FROM eval_runs WHERE id=?', runId);
  if (!runRow) fail(404, 'eval_run_not_found', 'id');
  const run = toEvalRunView(runRow!);
  if (run.status !== 'running') fail(409, 'eval_run_closed', 'id', { status: run.status });
  if (typeof input.task_id !== 'string' || !input.task_id) fail(400, 'eval_invalid_task_id', 'task_id');
  const taskId = input.task_id as string;
  const task = store.get('SELECT * FROM eval_tasks WHERE id=? AND set_id=?', taskId, run.set_id);
  if (!task) fail(404, 'eval_task_not_found', 'task_id');
  if (String(task!.split) !== run.split) fail(400, 'eval_split_mismatch', 'task_id');
  const repetition = input.repetition === undefined ? 0 : nonNegativeInt(input.repetition, 'repetition');
  // A run has exactly one sample per task. Charging repeated samples while summarising only repetition 0
  // would let a run consume budget and still be permanently incomplete.
  if (repetition !== 0) fail(400, 'eval_repetition_unsupported', 'repetition');
  if (run.planned_task_ids.length && !run.planned_task_ids.includes(taskId)) fail(400, 'eval_task_not_planned', 'task_id');
  const status = parseResultStatus(input.status);
  const scores = evalJsonObject(input.scores ?? {}, 'scores', 64 * 1024);
  // The sidecar emits `correct ∈ [0,1]` and non-negative `tokens`; anything else would make the summary's
  // arithmetic meaningless without failing the write. Validate what the ledger is allowed to store.
  const correct = (scores as Record<string, unknown>).correct;
  // A `graded` result without `correct` would be counted as 0 by the summary while still consuming
  // budget, which hides a grader bug as a real failure. Require the score to be explicit.
  if (status === 'graded' && correct === undefined) fail(400, 'eval_invalid_correct', 'scores');
  if (correct !== undefined && (typeof correct !== 'number' || !Number.isFinite(correct) || correct < 0 || correct > 1)) {
    fail(400, 'eval_invalid_correct', 'scores');
  }
  const tokenScore = (scores as Record<string, unknown>).tokens;
  if (tokenScore !== undefined && (typeof tokenScore !== 'number' || !Number.isFinite(tokenScore) || tokenScore < 0)) {
    fail(400, 'eval_invalid_tokens', 'scores');
  }
  if (input.failures !== undefined && (!Array.isArray(input.failures) || input.failures.length > 64 || input.failures.some(item => typeof item !== 'string' || !item || item.length > 64))) {
    fail(400, 'eval_invalid_failures', 'failures');
  }
  const failures = Array.isArray(input.failures) ? [...new Set(input.failures as string[])] : [];
  const durationMs = input.duration_ms === undefined ? 0 : nonNegativeInt(input.duration_ms, 'duration_ms');
  // `not_started` is derived from the missing results; billing it would hide token spend behind a status
  // that does not appear in any count.
  if (status === 'not_started' && resultTokens(JSON.stringify(scores)) > 0) {
    fail(400, 'eval_not_started_tokens', 'scores');
  }
  return store.transaction(() => {
    const previous = store.get('SELECT scores FROM eval_results WHERE run_id=? AND task_id=? AND repetition=?', runId, taskId, repetition);
    const before = previous ? resultTokens(previous.scores) : 0;
    const after = resultTokens(JSON.stringify(scores));
    const delta = after - before;
    if (delta !== 0) {
      // The charge belongs to the natural day it is written, matching the day a new run reserves its slot;
      // otherwise a run that crosses UTC midnight can borrow the previous day's quota.
      const day = dayOf(nowIso()), limits = evalBudgetLimits(store, run.repository_id);
      const used = store.get('SELECT tokens FROM eval_budgets WHERE repository_id=? AND day=?', run.repository_id, day);
      const current = Number(used?.tokens ?? 0);
      if (delta > 0 && current + delta > limits.tokens) fail(429, 'eval_budget_exhausted', 'tokens', { limit: limits.tokens });
      store.run(
        'INSERT INTO eval_budgets(repository_id,day,runs,tokens) VALUES(?,?,0,?) ON CONFLICT(repository_id,day) DO UPDATE SET tokens=max(0,tokens+?)',
        run.repository_id, day, Math.max(0, delta), delta,
      );
    }
    store.run(
      `INSERT INTO eval_results(run_id,task_id,repetition,split,status,scores,failures,duration_ms,created_at)
       VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(run_id,task_id,repetition) DO UPDATE SET status=excluded.status,scores=excluded.scores,
         failures=excluded.failures,duration_ms=excluded.duration_ms,created_at=excluded.created_at`,
      runId, taskId, repetition, run.split, status, JSON.stringify(scores),
      JSON.stringify(failures), durationMs, nowIso(),
    );
    return toEvalResultView(store.get('SELECT * FROM eval_results WHERE run_id=? AND task_id=? AND repetition=?', runId, taskId, repetition)!);
  });
}

/** Records which CO-RSI run produced this ledger's projection. */
export function attachEvalRsiRun(
  store: Store,
  runId: string,
  input: { rsi_run_id?: unknown; runtime_id?: unknown },
): void {
  const row = store.get('SELECT status FROM eval_runs WHERE id=?', runId);
  if (!row) fail(404, 'eval_run_not_found', 'id');
  if (String(row!.status) !== 'running') fail(409, 'eval_run_closed', 'id', { status: String(row!.status) });
  const rsiRunId = typeof input.rsi_run_id === 'string' && input.rsi_run_id && input.rsi_run_id.length <= 200 ? input.rsi_run_id : null;
  const runtimeId = typeof input.runtime_id === 'string' && input.runtime_id && input.runtime_id.length <= 200 ? input.runtime_id : null;
  store.run('UPDATE eval_runs SET rsi_run_id=?, runtime_id=? WHERE id=?', rsiRunId, runtimeId, runId);
}

export function finalizeEvalRun(
  store: Store,
  runId: string,
  status: unknown,
  actor: string,
  reason?: string,
): EvalRunView {
  if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') fail(400, 'eval_invalid_run_status', 'status');
  const row = store.get('SELECT * FROM eval_runs WHERE id=?', runId);
  if (!row) fail(404, 'eval_run_not_found', 'id');
  if (String(row!.status) !== 'running') {
    if (String(row!.status) === status) return toEvalRunView(row!);
    fail(409, 'eval_run_closed', 'id', { status: String(row!.status) });
  }
  const failureReason = status === 'failed'
    ? (typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 4000) : null)
    : null;
  store.transaction(() => {
    store.run('UPDATE eval_runs SET status=?, failure_reason=?, completed_at=? WHERE id=?', status as string, failureReason, nowIso(), runId);
    store.audit(actor, 'eval.run_finalized', runId + ':' + String(status), String(row!.repository_id));
  });
  return toEvalRunView(store.get('SELECT * FROM eval_runs WHERE id=?', runId)!);
}

/** Cost accounting for one model call made while producing an evaluation result. */
export function recordEvalUsage(
  store: Store,
  runId: string,
  input: { task_id?: unknown; model_id?: unknown; input_tokens?: unknown; output_tokens?: unknown; cost?: unknown },
): void {
  const runRow = store.get('SELECT * FROM eval_runs WHERE id=?', runId);
  if (!runRow) fail(404, 'eval_run_not_found', 'id');
  const run = toEvalRunView(runRow!);
  if (run.status !== 'running') fail(409, 'eval_run_closed', 'id', { status: run.status });
  if (typeof input.task_id !== 'string' || !input.task_id) fail(400, 'eval_invalid_task_id', 'task_id');
  const taskId = input.task_id as string;
  const task = store.get('SELECT id,split FROM eval_tasks WHERE id=? AND set_id=?', taskId, run.set_id);
  if (!task) fail(404, 'eval_task_not_found', 'task_id');
  if (String(task!.split) !== run.split) fail(400, 'eval_split_mismatch', 'task_id');
  if (run.planned_task_ids.length && !run.planned_task_ids.includes(taskId)) fail(400, 'eval_task_not_planned', 'task_id');
  if (typeof input.model_id !== 'string' || !input.model_id) fail(400, 'eval_invalid_model_id', 'model_id');
  const modelId = input.model_id as string;
  const inputTokens = input.input_tokens === undefined ? 0 : nonNegativeInt(input.input_tokens, 'input_tokens');
  const outputTokens = input.output_tokens === undefined ? 0 : nonNegativeInt(input.output_tokens, 'output_tokens');
  const cost = input.cost === undefined ? null : Number(input.cost);
  if (cost !== null && (!Number.isFinite(cost) || cost < 0)) fail(400, 'eval_invalid_cost', 'cost');
  store.run(
    'INSERT INTO eval_usage(run_id,task_id,model_id,input_tokens,output_tokens,cost,created_at) VALUES(?,?,?,?,?,?,?)',
    runId, taskId, modelId, inputTokens, outputTokens, cost, nowIso(),
  );
}

/**
 * Deletes per-call usage rows of runs that closed before `beforeIso`, in bounded batches. Results and run
 * summaries stay: they are the evidence later comparisons read, while `eval_usage` grows with every model
 * call and is only needed while a run is being investigated.
 */
export function pruneEvalUsage(store: Store, beforeIso: string, limit = 500): number {
  if (!store.hasTable('eval_usage') || !store.hasTable('eval_runs')) return 0;
  return Number(store.run(
    `DELETE FROM eval_usage WHERE rowid IN (
       SELECT u.rowid FROM eval_usage u JOIN eval_runs r ON r.id=u.run_id
       WHERE r.completed_at IS NOT NULL AND r.completed_at < ? LIMIT ?
     )`,
    beforeIso, Math.max(1, limit),
  ).changes);
}

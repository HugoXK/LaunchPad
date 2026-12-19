import { TaskError } from '../../agent/common.js';
import { openModel, type RuntimeModel } from '../../agent/model.js';
import { PLATFORM_RISK_TYPE_IDS, PLATFORM_RISK_TYPES } from '../../approval/policy.js';
import { readApprovalPolicy } from '../../approval/storage.js';
import { fail, randomId, type Json } from '../../core/security.js';
import { oldSql } from '../../db/old-sql.js';
import type { Row, Store } from '../../storage/database.js';
import { oldRow } from '../../tasks/repo/shape.js';
import { evalCost, evalModelCompletion, type EvalCompletionOutcome } from '../run-completion.js';
import { evalHasContract } from '../scoring.js';
import { getEvalTask } from '../service.js';
import { parseEvalSplit, type EvalSplit, type EvalTaskDetail } from '../storage.js';
import { resolveRunModel } from '../run-service.js';
import {
  buildReplayReviewPrompt,
  buildReplayRiskClassifierPrompt,
  buildReplaySecurityScanPrompt,
  type ReplayRiskTypeOption,
} from './prompt.js';
import { replayRedactor } from './redact.js';
import { resolveReplaySnapshot, replayTargetFromContext } from './snapshot.js';
import {
  buildReplayMetrics,
  buildReplayRiskMetrics,
  replayRoster,
  replayRosterCount,
  summarizeReplayUsage,
  toReplayResultDetail,
  toReplayResultSummary,
  toReplayRunSummary,
  toReplayUsageSummary,
  type ReplayRiskMetricEntry,
} from './storage.js';
import {
  deterministicSecurityScan,
  deterministicSecurityScanText,
  replayObservedForTarget,
  replayTaskKind,
  replayVerdictForTarget,
  riskTypesForExpected,
  scoreReplayTargetOutput,
  securityClassesForExpected,
  validateReplayOutput,
  validateRiskClassifierOutput,
  validateSecurityScanOutput,
  type ReplayTargetOutput,
} from './targets.js';
import {
  REPLAY_TARGETS,
  REPLAY_TARGET_VERSIONS,
  type ReplayKind,
  type ReplayResultStatus,
  type ReplayResultSummary,
  type ReplayRunSummary,
  type ReplaySnapshotLimits,
  type ReplayTarget,
  type ReplayTaskSource,
} from './types.js';

const nowIso = () => new Date().toISOString();

function riskTypeOptions(policy: { risk_types: Array<{ id: string; name: string; description: string }> }): ReplayRiskTypeOption[] {
  const options: ReplayRiskTypeOption[] = [];
  const seen = new Set<string>();
  for (const id of PLATFORM_RISK_TYPE_IDS) {
    const type = PLATFORM_RISK_TYPES[id];
    if (!type || seen.has(id)) continue;
    seen.add(id);
    options.push({ id, name: type.name, description: type.description });
  }
  for (const type of policy.risk_types) {
    if (seen.has(type.id)) continue;
    seen.add(type.id);
    options.push({ id: type.id, name: type.name, description: type.description });
  }
  return options;
}

function parseJsonValue(raw: unknown): unknown {
  if (typeof raw !== 'string' || !raw.trim()) return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

function parseJsonStringArray(raw: unknown): string[] {
  const value = parseJsonValue(raw);
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function parseObservedRiskTypes(raw: unknown): string[] {
  const value = parseJsonValue(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const types = (value as Record<string, unknown>).risk_types;
  return Array.isArray(types) ? types.filter((item): item is string => typeof item === 'string') : [];
}

/** Abort handles of replay runs currently executing in this process. */
const activeControllers = new Map<string, AbortController>();

export interface ReplayApiOptions {
  githubUrl?: string;
  limits?: Partial<ReplaySnapshotLimits>;
}

interface ReplayContext {
  githubUrl?: string;
  limits?: Partial<ReplaySnapshotLimits>;
}

async function requireReplayRun(store: Store, id: string): Promise<Row> {
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) fail(404, 'eval_replay_run_not_found', 'id');
  const [row] = await store.pg.sql`SELECT * FROM eval_replay_runs WHERE id=${id}`;
  if (!row) fail(404, 'eval_replay_run_not_found', 'id');
  return row as Row;
}

async function requireSet(store: Store, setId: unknown): Promise<Row> {
  if (typeof setId !== 'string' || !setId || setId.includes('\0')) fail(400, 'eval_invalid_set_id', 'set_id');
  const [set] = await store.pg.sql`SELECT id, repository_id FROM eval_sets WHERE id=${setId as string}`;
  if (!set) fail(404, 'eval_set_not_found', 'set_id');
  return set as Row;
}

export function parseReplayTarget(value: unknown): ReplayTarget {
  if (value === undefined || value === null) return 'ai_review';
  if (typeof value !== 'string' || !(REPLAY_TARGETS as readonly string[]).includes(value)) {
    return fail(400, 'eval_replay_invalid_target', 'target');
  }
  return value as ReplayTarget;
}

export async function createReplayRun(
  store: Store,
  input: { set_id?: unknown; model_id?: unknown; split?: unknown; target?: unknown },
  actor: string,
): Promise<ReplayRunSummary> {
  const set = await requireSet(store, input.set_id);
  const repositoryId = String(set.repository_id);
  const target = parseReplayTarget(input.target);
  const split = input.split === undefined || input.split === null ? null : parseEvalSplit(input.split);
  const model = target === 'security_scan_deterministic'
    ? { model_id: 'deterministic', model_name: 'security-scan-deterministic' }
    : await resolveRunModel(store, repositoryId, input.model_id);
  if (await replayRosterCount(store, String(set.id), split) < 1) fail(400, 'eval_replay_no_tasks', 'set_id');
  const id = randomId();
  await store.pg.transaction(async () => {
    await store.pg.sql`INSERT INTO eval_replay_runs
      (id,repository_id,set_id,model_id,model_name,target,target_version,split,status,tasks_total,created_at,created_by)
      VALUES (${id},${repositoryId},${String(set.id)},${model.model_id},${model.model_name},${target},${REPLAY_TARGET_VERSIONS[target]},${split},'pending',0,${nowIso()},${actor})`;
    store.audit(actor, 'eval.replay_run_created', id, repositoryId);
  });
  return getReplayRun(store, id);
}

export async function getReplayRun(store: Store, id: string): Promise<ReplayRunSummary> {
  return toReplayRunSummary(await requireReplayRun(store, id));
}

export async function listReplayRuns(
  store: Store,
  options: { repositoryId?: string; setId?: string; offset?: number; limit?: number } = {},
): Promise<{ runs: ReplayRunSummary[]; total: number; next_offset: number | null }> {
  const statements = oldSql(store.pg);
  const clauses: string[] = [];
  const args: string[] = [];
  if (options.repositoryId) { clauses.push('repository_id=?'); args.push(options.repositoryId); }
  if (options.setId) { clauses.push('set_id=?'); args.push(options.setId); }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const total = Number((await statements.get(`SELECT count(*) AS n FROM eval_replay_runs ${where}`, ...args))?.n ?? 0);
  const rows = await statements.all(`SELECT * FROM eval_replay_runs ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, ...args, limit, offset);
  return { runs: rows.map(toReplayRunSummary), total, next_offset: offset + rows.length < total ? offset + rows.length : null };
}

async function markReplayRunFailed(store: Store, id: string, error: string): Promise<void> {
  await store.pg.sql`UPDATE eval_replay_runs SET status='failed', error=${error.slice(0, 500)}, finished_at=${nowIso()}
    WHERE id=${id} AND status IN ('pending','running')`;
}

async function openReplayModel(store: Store, id: string, modelRow: Row): Promise<RuntimeModel> {
  try {
    return openModel(store, modelRow);
  } catch (error) {
    const reason = error instanceof TaskError ? String(error.code) : 'model_configuration_invalid';
    await markReplayRunFailed(store, id, 'eval_model_unavailable: ' + reason);
    return fail(409, 'eval_model_unavailable', 'model_id');
  }
}

async function insertUsage(
  store: Store,
  runId: string,
  taskId: string | null,
  model: RuntimeModel,
  outcome: EvalCompletionOutcome,
): Promise<void> {
  const id = randomId();
  const tokens = outcome.ok ? outcome.usage : { input_tokens: null, output_tokens: null, cached_input_tokens: null };
  const pricing = model.pricing;
  const cost = evalCost(pricing, tokens);
  await store.pg.sql`INSERT INTO eval_replay_usage
    (id,run_id,task_id,model_id,model_name,request_id,requested_at,duration_ms,http_status,state,
     input_tokens,output_tokens,cached_input_tokens,currency,input_per_million,output_per_million,cache_per_million,cost,error)
    VALUES (${id},${runId},${taskId},${model.id},${model.model},${randomId()},${nowIso()},
      ${outcome.ok ? outcome.duration_ms : null},${outcome.ok ? outcome.http_status : outcome.http_status},
      ${outcome.ok ? 'received' : outcome.state},
      ${tokens.input_tokens},${tokens.output_tokens},${tokens.cached_input_tokens},
      ${pricing?.currency ?? null},${pricing?.input_per_million ?? null},${pricing?.output_per_million ?? null},${pricing?.cache_per_million ?? null},
      ${cost},${outcome.ok ? null : outcome.error})`;
}

interface ResultInsert {
  runId: string;
  taskId: string;
  snapshotId: string | null;
  snapshotFingerprint: string | null;
  taskSource: ReplayTaskSource;
  kind: 'fault' | 'safe';
  split: EvalSplit;
  target: ReplayTarget;
  status: 'scored' | 'failed' | 'skipped';
  eligible: boolean;
  skipReason: 'stale_pr' | 'ineligible' | 'no_contract' | null;
  truncated: boolean;
  outOfScope?: boolean;
  scopeTags?: string[];
  verdict: 'must_fix' | 'clean' | null;
  passed: boolean | null;
  score: number | null;
  layers: unknown;
  observed: Json | null;
  error: string | null;
  startedAt: string;
  finishedAt: string;
}

async function insertResult(store: Store, row: ResultInsert): Promise<void> {
  await store.pg.sql`INSERT INTO eval_replay_results
    (id,run_id,task_id,snapshot_id,task_source,kind,split,target,target_version,status,eligible,skip_reason,truncated,
     out_of_scope,scope_tags,snapshot_fingerprint,verdict,passed,score,layers,observed,error,started_at,finished_at)
    VALUES (${randomId()},${row.runId},${row.taskId},${row.snapshotId},${row.taskSource},${row.kind},${row.split},${row.target},
      ${REPLAY_TARGET_VERSIONS[row.target]},${row.status},${row.eligible},${row.skipReason},${row.truncated},
      ${row.outOfScope === true},${JSON.stringify(row.scopeTags ?? [])}::jsonb,${row.snapshotFingerprint},${row.verdict},
      ${row.passed === null ? null : row.passed ? 1 : 0},${row.score},
      ${row.layers === null ? null : JSON.stringify(row.layers)},${row.observed === null ? null : JSON.stringify(row.observed)},
      ${row.error},${row.startedAt},${row.finishedAt})`;
}

async function executeReplayTask(
  store: Store,
  run: Row,
  task: EvalTaskDetail,
  model: RuntimeModel | null,
  signal: AbortSignal,
  context: ReplayContext,
): Promise<void> {
  const started = nowIso();
  const runId = String(run.id);
  const target = String(run.target) as ReplayTarget;
  const source = task.source as ReplayTaskSource;
  const kind = replayTaskKind(source);
  if (!kind) return;
  const base = {
    runId, taskId: task.id, taskSource: source, kind, split: task.split, target,
  } as const;
  const finish = async (row: Omit<ResultInsert, keyof typeof base | 'startedAt' | 'finishedAt'>) =>
    insertResult(store, { ...base, ...row, startedAt: started, finishedAt: nowIso() });

  if (!evalHasContract(task.expected)) {
    await finish({
      snapshotId: null, snapshotFingerprint: null, status: 'skipped', eligible: false, skipReason: 'no_contract',
      truncated: false, verdict: null, passed: null, score: null, layers: null, observed: null, error: 'no_contract',
    });
    return;
  }

  const prTarget = replayTargetFromContext(task.context, task.repository_id);
  if (!prTarget) {
    await finish({
      snapshotId: null, snapshotFingerprint: null, status: 'skipped', eligible: false, skipReason: 'ineligible',
      truncated: false, verdict: null, passed: null, score: null, layers: null, observed: null, error: 'ineligible_missing_pr_context',
    });
    return;
  }

  const snapshotResult = await resolveReplaySnapshot(store, prTarget, { githubUrl: context.githubUrl, limits: context.limits });
  if (snapshotResult.status === 'stale_pr') {
    await finish({
      snapshotId: null, snapshotFingerprint: null, status: 'skipped', eligible: false, skipReason: 'stale_pr',
      truncated: false, verdict: null, passed: null, score: null, layers: null, observed: null, error: 'stale_pr',
    });
    return;
  }
  if (snapshotResult.status === 'ineligible') {
    await finish({
      snapshotId: null, snapshotFingerprint: null, status: 'skipped', eligible: false, skipReason: 'ineligible',
      truncated: false, verdict: null, passed: null, score: null, layers: null, observed: null, error: snapshotResult.reason,
    });
    return;
  }
  if (snapshotResult.status === 'failed') {
    await finish({
      snapshotId: null, snapshotFingerprint: null, status: 'failed', eligible: true, skipReason: null,
      truncated: false, verdict: null, passed: null, score: null, layers: null, observed: null, error: snapshotResult.error,
    });
    return;
  }

  const snapshot = snapshotResult.snapshot;
  const snapshotFields = { snapshotId: snapshot.id, snapshotFingerprint: snapshot.fingerprint };

  let riskOptions: ReplayRiskTypeOption[] | null = null;
  if (target === 'risk_classifier') {
    const stored = await readApprovalPolicy(store, task.repository_id);
    riskOptions = riskTypeOptions(stored.policy);
  }
  const scopeTags = target === 'risk_classifier'
    ? riskTypesForExpected(task.expected, (riskOptions ?? []).map(option => option.id))
    : [];
  const securityOutOfScope = (target === 'security_scan_ai' || target === 'security_scan_deterministic')
    && kind === 'fault' && securityClassesForExpected(task.expected).length === 0;

  if (target === 'security_scan_deterministic') {
    const output = deterministicSecurityScan(snapshot);
    const rawText = deterministicSecurityScanText(output);
    const scored = scoreReplayTargetOutput(task.expected, target, rawText, output);
    if (!scored) {
      await finish({
        ...snapshotFields, status: 'failed', eligible: !securityOutOfScope, skipReason: null, truncated: snapshot.truncated,
        outOfScope: securityOutOfScope, scopeTags, verdict: replayVerdictForTarget(target, output),
        passed: null, score: null, layers: null,
        observed: replayObservedForTarget(target, rawText, output), error: 'replay_contract_drift',
      });
      return;
    }
    await finish({
      ...snapshotFields, status: 'scored', eligible: !securityOutOfScope, skipReason: null, truncated: snapshot.truncated,
      outOfScope: securityOutOfScope, scopeTags, verdict: replayVerdictForTarget(target, output),
      passed: scored.score.passed, score: scored.score.score, layers: scored.score.layers,
      observed: scored.observed, error: null,
    });
    return;
  }

  if (!model) {
    await finish({
      ...snapshotFields, status: 'failed', eligible: !securityOutOfScope, skipReason: null, truncated: snapshot.truncated,
      outOfScope: securityOutOfScope, scopeTags, verdict: null, passed: null, score: null, layers: null, observed: null,
      error: 'model_configuration_invalid',
    });
    return;
  }

  const redactor = replayRedactor(store, task.repository_id);
  const promptTask = { title: task.title, context: task.context };
  const prompt = target === 'ai_review'
    ? buildReplayReviewPrompt(promptTask, snapshot, redactor)
    : target === 'security_scan_ai'
      ? buildReplaySecurityScanPrompt(promptTask, snapshot, redactor)
      : buildReplayRiskClassifierPrompt(promptTask, snapshot, redactor, riskOptions ?? []);
  const outcome = await evalModelCompletion(model, prompt, signal);
  await insertUsage(store, runId, task.id, model, outcome);

  if (outcome.ok) {
    let value: ReplayTargetOutput | null = null;
    let validationError: string | null = null;
    if (target === 'ai_review') {
      const validation = validateReplayOutput(outcome.text);
      if (validation.ok) value = validation.value; else validationError = validation.error;
    } else if (target === 'security_scan_ai') {
      const validation = validateSecurityScanOutput(outcome.text);
      if (validation.ok) value = validation.value; else validationError = validation.error;
    } else {
      const validation = validateRiskClassifierOutput(outcome.text, (riskOptions ?? []).map(option => option.id));
      if (validation.ok) value = validation.value; else validationError = validation.error;
    }
    if (!value) {
      await finish({
        ...snapshotFields, status: 'failed', eligible: !securityOutOfScope, skipReason: null, truncated: snapshot.truncated,
        outOfScope: securityOutOfScope, scopeTags, verdict: null, passed: null, score: null, layers: null,
        observed: { output: outcome.text }, error: validationError ?? 'replay_output_invalid_contract',
      });
      return;
    }
    const verdict = replayVerdictForTarget(target, value);
    const scored = scoreReplayTargetOutput(task.expected, target, outcome.text, value);
    if (!scored) {
      await finish({
        ...snapshotFields, status: 'failed', eligible: !securityOutOfScope, skipReason: null, truncated: snapshot.truncated,
        outOfScope: securityOutOfScope, scopeTags, verdict, passed: null, score: null, layers: null,
        observed: replayObservedForTarget(target, outcome.text, value), error: 'replay_contract_drift',
      });
      return;
    }
    await finish({
      ...snapshotFields, status: 'scored', eligible: !securityOutOfScope, skipReason: null, truncated: snapshot.truncated,
      outOfScope: securityOutOfScope, scopeTags, verdict, passed: scored.score.passed, score: scored.score.score,
      layers: scored.score.layers, observed: scored.observed, error: null,
    });
    return;
  }
  if (outcome.state === 'cancelled') return; // the run was cancelled mid-task: usage stays, no result row
  await finish({
    ...snapshotFields, status: 'failed', eligible: !securityOutOfScope, skipReason: null, truncated: snapshot.truncated,
    outOfScope: securityOutOfScope, scopeTags, verdict: null, passed: null, score: null, layers: null, observed: null, error: outcome.error,
  });
}

async function finalizeReplayRun(store: Store, id: string): Promise<void> {
  await store.pg.transaction(async () => {
    const [locked] = await store.pg.sql`SELECT status FROM eval_replay_runs WHERE id=${id} FOR UPDATE`;
    if (!locked) return;
    const status = String(locked.status);
    if (status !== 'running' && status !== 'cancelled') return;
    const [counters] = await store.pg.sql`SELECT
      count(*)::integer AS total,
      count(*) FILTER (WHERE status='scored')::integer AS succeeded,
      count(*) FILTER (WHERE status='failed')::integer AS failed,
      count(*) FILTER (WHERE status='skipped')::integer AS skipped,
      count(*) FILTER (WHERE skip_reason='stale_pr')::integer AS stale,
      count(*) FILTER (WHERE skip_reason='ineligible')::integer AS ineligible,
      count(*) FILTER (WHERE truncated)::integer AS truncated
      FROM eval_replay_results WHERE run_id=${id}`;
    const total = Number(counters?.total ?? 0);
    const succeeded = Number(counters?.succeeded ?? 0);
    const failed = Number(counters?.failed ?? 0);
    const skipped = Number(counters?.skipped ?? 0);
    const stale = Number(counters?.stale ?? 0);
    const ineligible = Number(counters?.ineligible ?? 0);
    const truncated = Number(counters?.truncated ?? 0);
    if (status === 'running') {
      await store.pg.sql`UPDATE eval_replay_runs SET status='completed', finished_at=${nowIso()},
        tasks_succeeded=${succeeded}, tasks_failed=${failed}, tasks_skipped=${skipped},
        tasks_stale=${stale}, tasks_ineligible=${ineligible}, tasks_truncated=${truncated}
        WHERE id=${id} AND status='running'`;
    } else {
      await store.pg.sql`UPDATE eval_replay_runs SET finished_at=coalesce(finished_at,${nowIso()}),
        tasks_succeeded=${succeeded}, tasks_failed=${failed}, tasks_skipped=${skipped},
        tasks_stale=${stale}, tasks_ineligible=${ineligible}, tasks_truncated=${truncated}
        WHERE id=${id} AND status='cancelled'`;
    }
    void total;
  });
}

/**
 * Explicitly starts a pending replay run and executes it synchronously inside this call: the
 * outcome-mined roster is replayed serially, snapshots are cached by (repository, PR, head SHA),
 * every model call is metered in `eval_replay_usage`, and one task's failure never aborts the run.
 */
export async function startReplayRun(
  store: Store,
  id: string,
  actor: string,
  options: ReplayApiOptions = {},
): Promise<ReplayRunSummary> {
  const run = await requireReplayRun(store, id);
  if (String(run.status) !== 'pending') fail(409, 'eval_replay_run_not_pending', 'id');
  const repositoryId = String(run.repository_id);
  const split = (run.split === null || run.split === undefined ? null : String(run.split)) as EvalSplit | null;

  const target = String(run.target) as ReplayTarget;
  let model: RuntimeModel | null = null;
  if (target !== 'security_scan_deterministic') {
    const [found] = await store.pg.sql`SELECT * FROM models WHERE id=${String(run.model_id)}`;
    const modelRow = found ? oldRow(found) as Row : undefined;
    if (!modelRow) {
      await markReplayRunFailed(store, id, 'eval_model_unavailable: model_not_found');
      fail(409, 'eval_model_unavailable', 'model_id');
    }
    model = await openReplayModel(store, id, modelRow!);
  }

  const roster = await replayRoster(store, String(run.set_id), split);
  const transitioned = await store.pg.transaction(async () => {
    const result = await store.pg.sql`UPDATE eval_replay_runs SET status='running', started_at=${nowIso()}, tasks_total=${roster.length}
      WHERE id=${id} AND status='pending' RETURNING id`;
    if (!result.length) return false;
    store.audit(actor, 'eval.replay_run_started', id, repositoryId);
    return true;
  });
  if (!transitioned) fail(409, 'eval_replay_run_not_pending', 'id');

  const controller = new AbortController();
  activeControllers.set(id, controller);
  const context: ReplayContext = { githubUrl: options.githubUrl, limits: options.limits };
  try {
    for (const item of roster) {
      if (controller.signal.aborted) break;
      const [current] = await store.pg.sql`SELECT status FROM eval_replay_runs WHERE id=${id}`;
      if (String(current?.status) !== 'running') break;
      const task = await getEvalTask(store, String(item.id));
      await executeReplayTask(store, run, task, model, controller.signal, context);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 300) : String(error);
    await markReplayRunFailed(store, id, 'eval_replay_run_error: ' + detail);
    return await getReplayRun(store, id);
  } finally {
    activeControllers.delete(id);
  }
  await finalizeReplayRun(store, id);
  return getReplayRun(store, id);
}

export async function cancelReplayRun(store: Store, id: string, actor: string): Promise<ReplayRunSummary> {
  const run = await requireReplayRun(store, id);
  const status = String(run.status);
  if (status !== 'pending' && status !== 'running') fail(409, 'eval_replay_run_not_cancellable', 'id');
  await store.pg.transaction(async () => {
    const rows = await store.pg.sql`UPDATE eval_replay_runs SET status='cancelled', error='eval_replay_run_cancelled', finished_at=${nowIso()}
      WHERE id=${id} AND status IN ('pending','running') RETURNING id`;
    if (!rows.length) fail(409, 'eval_replay_run_not_cancellable', 'id');
    store.audit(actor, 'eval.replay_run_cancelled', id, String(run.repository_id));
  });
  activeControllers.get(id)?.abort();
  return getReplayRun(store, id);
}

export async function getReplayResult(store: Store, id: string): Promise<ReturnType<typeof toReplayResultDetail>> {
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) fail(404, 'eval_replay_result_not_found', 'id');
  const [row] = await store.pg.sql`SELECT * FROM eval_replay_results WHERE id=${id}`;
  if (!row) fail(404, 'eval_replay_result_not_found', 'id');
  return toReplayResultDetail(row as Row);
}

/** Report: run summary, per-split metrics, result summaries (no raw observed) and replay-private usage. */
export async function getReplayReport(store: Store, id: string): Promise<Json> {
  const run = await getReplayRun(store, id);
  const resultRows = await store.pg.sql`SELECT * FROM eval_replay_results WHERE run_id=${id} ORDER BY started_at, id`;
  const rows = resultRows as Row[];
  const results: ReplayResultSummary[] = rows.map(toReplayResultSummary);
  const usageRows = await store.pg.sql`SELECT * FROM eval_replay_usage WHERE run_id=${id} ORDER BY requested_at, id`;
  const usage = (usageRows as Row[]).map(toReplayUsageSummary);
  const metrics = buildReplayMetrics(results);
  const riskEntries: ReplayRiskMetricEntry[] = rows.map(row => ({
    split: String(row.split) as ReplayResultSummary['split'],
    kind: String(row.kind) as ReplayKind,
    status: String(row.status) as ReplayResultStatus,
    eligible: row.eligible === true || Number(row.eligible) === 1,
    truncated: row.truncated === true || Number(row.truncated) === 1,
    out_of_scope: row.out_of_scope === true || Number(row.out_of_scope) === 1,
    scope_tags: parseJsonStringArray(row.scope_tags),
    output_risk_types: parseObservedRiskTypes(row.observed),
  }));
  const riskMetrics = run.target === 'risk_classifier' ? buildReplayRiskMetrics(riskEntries) : null;
  return {
    run,
    target: run.target,
    target_version: run.target_version,
    primary_split: metrics.primary_split,
    metrics,
    risk_metrics: riskMetrics,
    results,
    usage: summarizeReplayUsage(usage),
    usage_rows: usage,
  } as unknown as Json;
}

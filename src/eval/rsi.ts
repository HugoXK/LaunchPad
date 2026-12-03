import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Store } from '../storage/database.js';
import { fail, type Json } from '../core/security.js';
import {
  attachEvalRsiRun,
  evalBudgetLimits,
  finalizeEvalRun,
  getEvalRun,
  recordEvalResult,
  toEvalRunView,
  type EvalRunSummary,
  type EvalRunView,
} from './runs.js';

/**
 * LaunchPad's side of the CO-RSI boundary.
 *
 * The control plane turns one ledger run into CO-RSI's own input document (`spec.json`), asks the
 * sidecar to run it, and projects the committed report back into `eval_results`. Scoring, Scope,
 * snapshots and grading all stay inside the pinned kernel; this module never decides a score.
 */
export interface EvalReportTask {
  evaluation_id?: string;
  split?: string;
  task_id?: string;
  repetition?: number;
  status?: string;
  scores?: { correct?: number; tokens?: number };
  changed_paths?: string[];
  score_source?: string | null;
}

export interface EvalReport {
  schema_version?: number;
  run_id?: string;
  runtime_id?: string | null;
  status: string;
  mode?: string | null;
  reason?: string | null;
  exit_code?: number;
  complete_read?: boolean;
  error?: string;
  stderr?: string;
  per_task?: EvalReportTask[];
  evaluations?: Json[];
  attempts?: Json[];
  usage?: Json;
}

export interface EvalJob {
  directory: string;
  workspace: string;
  specPath: string;
  outputDir: string;
  splitPath: string;
}

export type EvalRunner = (job: EvalJob & { timeoutMs: number }) => Promise<EvalReport>;

export interface EvalExecuteOptions {
  /** Directory that holds each run's materialized bundle, split file and sidecar output. */
  root: string;
  runner: EvalRunner;
  timeoutMs: number;
}

const RSI_HOME = fileURLToPath(new URL('../../rsi', import.meta.url));
const DEFAULT_TIMEOUT_MS = 15 * 60_000;

export function evalTimeoutMs(env = process.env): number {
  const raw = Number(env.BOT_EVAL_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw < 60_000) return DEFAULT_TIMEOUT_MS;
  return Math.min(raw, 2 * 3600_000);
}

/** Run directories live beside the database, like the other evidence directories. */
export function evalRunRoot(store: Store, env = process.env): string {
  if (env.BOT_EVAL_RUNS_DIR) return env.BOT_EVAL_RUNS_DIR;
  if (store.path === ':memory:') return join(tmpdir(), 'launchpad-eval-runs');
  return join(dirname(store.path), 'eval-runs');
}

function writePrivate(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content, { encoding: 'utf-8', mode: 0o600 });
}

/**
 * Materialize the frozen bundle and the task split file, then write the spec the sidecar runs.
 * Everything under the run directory is owned by the control plane; no host path from the request
 * reaches CO-RSI.
 */
export function prepareEvalRun(store: Store, runView: EvalRunView, root: string): EvalJob {
  const directory = join(root, runView.id);
  rmSync(directory, { recursive: true, force: true });
  const workspace = join(directory, 'bundle');
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  for (const [path, content] of Object.entries(runView.target.files)) writePrivate(join(workspace, path), content);

  const planned = new Set(runView.planned_task_ids);
  const rows = store.all('SELECT * FROM eval_tasks WHERE set_id=? AND split=? ORDER BY id', runView.set_id, runView.split)
    .filter(row => planned.has(String(row.id)))
    .map(row => ({
      task_id: String(row.id),
      prompt: String(row.prompt),
      context: String(row.context ?? '{}'),
      allowed_paths: parseJsonArray(row.allowed_paths),
      verify: parseJsonArray(row.verify),
      expected: parseJson(row.expected),
    }));
  if (!rows.length) fail(409, 'eval_run_no_tasks', 'split');

  const splitPath = join(directory, 'tasks', 'val.json');
  writePrivate(splitPath, JSON.stringify(rows));

  const limits = evalBudgetLimits(store, runView.repository_id);
  const used = store.get(
    'SELECT tokens FROM eval_budgets WHERE repository_id=? AND day=?',
    runView.repository_id, Math.floor(Date.now() / 86_400_000),
  );
  const remaining = limits.tokens - Number(used?.tokens ?? 0);
  if (remaining <= 0) fail(429, 'eval_budget_exhausted', 'tokens', { limit: limits.tokens });

  const spec = {
    schema_version: 1,
    // A LaunchPad run measures one fixed bundle; CO-RSI's frozen evaluation needs only the
    // Validation port and evaluates the root snapshot on it.
    mode: 'evaluate',
    run_id: runView.id,
    workspace,
    splits: { val: splitPath },
    scope: runView.target.scope,
    loop: { max_attempts: 0 },
    evaluation: { repetitions: 1 },
    budget: { token_limit: remaining },
  };
  const specPath = join(directory, 'spec.json');
  writePrivate(specPath, JSON.stringify(spec, null, 2));
  return { directory, workspace, specPath, outputDir: join(directory, 'run'), splitPath };
}

function parseJson(value: unknown): Json {
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseJsonArray(value: unknown): Json[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const RESULT_STATUS: Record<string, 'graded' | 'failure' | 'error' | 'cancelled'> = {
  graded: 'graded',
  failure: 'failure',
  failed: 'failure',
  error: 'error',
  cancelled: 'cancelled',
};

/** Project a CO-RSI report into the ledger without inventing a score for a missing task. */
export function importEvalReport(
  store: Store,
  runView: EvalRunView,
  report: EvalReport,
): EvalRunSummary {
  attachEvalRsiRun(store, runView.id, {
    rsi_run_id: report.run_id,
    runtime_id: report.runtime_id ?? undefined,
  });
  const seen = new Set<string>();
  for (const task of report.per_task ?? []) {
    const taskId = typeof task.task_id === 'string' ? task.task_id : '';
    if (!taskId || seen.has(taskId) || !runView.planned_task_ids.includes(taskId)) continue;
    const status = RESULT_STATUS[String(task.status ?? '')];
    // `not_started` is the absence of a row, not a row with an empty score.
    if (!status) continue;
    seen.add(taskId);
    const scores: Record<string, unknown> = {};
    const correct = Number(task.scores?.correct);
    const tokens = Number(task.scores?.tokens);
    if (status === 'graded') {
      if (!Number.isFinite(correct) || correct < 0 || correct > 1) {
        // The kernel said graded but produced an unusable score: record an error, never a pass.
        recordEvalResult(store, runView.id, { task_id: taskId, status: 'error', failures: ['eval_invalid_score'] });
        continue;
      }
      scores.correct = correct;
    }
    if (Number.isFinite(tokens) && tokens >= 0) scores.tokens = Math.trunc(tokens);
    recordEvalResult(store, runView.id, {
      task_id: taskId,
      status,
      scores,
      failures: status === 'graded' ? [] : ['eval_' + status],
    });
  }
  const summary = getEvalRun(store, runView.id).summary;
  const stopped = report.status === 'stopped' && report.complete_read !== false;
  if (!stopped) {
    const reason = report.reason || report.error || report.stderr || `CO-RSI run ended as ${report.status}`;
    finalizeEvalRun(store, runView.id, 'failed', 'eval-sidecar', String(reason));
  } else {
    finalizeEvalRun(store, runView.id, 'completed', 'eval-sidecar');
  }
  return summary;
}

/** Execute one prepared run and project its report. A failed sidecar closes the run as failed. */
export async function executeEvalRun(
  store: Store,
  runId: string,
  options: EvalExecuteOptions,
): Promise<ReturnType<typeof getEvalRun>> {
  const row = store.get('SELECT * FROM eval_runs WHERE id=?', runId);
  if (!row) fail(404, 'eval_run_not_found', 'id');
  const runView = toEvalRunView(row!);
  if (runView.status !== 'running') fail(409, 'eval_run_closed', 'id', { status: runView.status });
  let job: EvalJob;
  try {
    job = prepareEvalRun(store, runView, options.root);
  } catch (error) {
    finalizeEvalRun(store, runId, 'failed', 'eval-sidecar', errorMessage(error));
    throw error;
  }
  let report: EvalReport;
  try {
    report = await options.runner({ ...job, timeoutMs: options.timeoutMs });
  } catch (error) {
    finalizeEvalRun(store, runId, 'failed', 'eval-sidecar', errorMessage(error));
    return getEvalRun(store, runId);
  }
  importEvalReport(store, runView, report);
  return getEvalRun(store, runId);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Default sidecar invocation: the same `launchpad_rsi` CLI a human runs locally, with the pinned
 * CO-RSI checkout on `PYTHONPATH`. Model credentials are inherited from the control plane's
 * short-lived environment, never written into the spec or the run directory.
 */
export function sidecarRunner(env = process.env): EvalRunner {
  return async job => {
    const python = env.BOT_EVAL_PYTHON || 'python3';
    const home = env.BOT_EVAL_RSI_HOME || RSI_HOME;
    const combined = [home, env.PYTHONPATH].filter(Boolean).join(':');
    const result = await runProcess(
      python,
      ['-m', 'launchpad_rsi', 'run', '--spec', job.specPath, '--output', job.outputDir],
      { ...env, PYTHONPATH: combined },
      job.timeoutMs,
    );
    if (result.code !== 0 && !result.stdout.trim()) {
      throw new Error(`eval sidecar exited ${result.code}: ${result.stderr.trim().slice(0, 2000)}`);
    }
    try {
      return JSON.parse(result.stdout) as EvalReport;
    } catch {
      throw new Error(`eval sidecar produced no report: ${result.stderr.trim().slice(0, 2000)}`);
    }
  };
}

function runProcess(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const limit = 1_000_000;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`eval sidecar exceeded ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', chunk => { if (stdout.length < limit) stdout += String(chunk); });
    child.stderr.on('data', chunk => { if (stderr.length < limit) stderr += String(chunk); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

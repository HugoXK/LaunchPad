import type { Store } from '../storage/database.js';
import { superAdmin, type Actor } from '../app/auth.js';
import { fail, type Json } from '../core/security.js';
import {
  createEvalSet,
  createEvalTask,
  getEvalSet,
  getEvalTask,
  importEvalTaskFromHistory,
  listEvalSets,
  listEvalTasks,
  retireEvalTask,
  updateEvalTask,
} from './service.js';
import { EVAL_SPLITS, EVAL_TASK_STATUSES, type EvalSplit, type EvalTaskStatus } from './storage.js';

const setRoute = /^\/api\/eval\/sets\/([A-Za-z0-9_-]{1,120})$/;
const setTasksRoute = /^\/api\/eval\/sets\/([A-Za-z0-9_-]{1,120})\/tasks$/;
const taskRoute = /^\/api\/eval\/tasks\/([A-Za-z0-9_-]{1,120})$/;
const taskRetireRoute = /^\/api\/eval\/tasks\/([A-Za-z0-9_-]{1,120})\/retire$/;

function page(raw: string | null, fallback: number, max: number): number {
  if (raw === null || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) fail(400, 'invalid_pagination');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > max) fail(400, 'invalid_pagination');
  return value;
}

function splitParam(raw: string | null): EvalSplit | undefined {
  if (!raw) return undefined;
  if (!(EVAL_SPLITS as readonly string[]).includes(raw)) fail(400, 'eval_invalid_split', 'split');
  return raw as EvalSplit;
}

function statusParam(raw: string | null): EvalTaskStatus | undefined {
  if (!raw) return undefined;
  if (!(EVAL_TASK_STATUSES as readonly string[]).includes(raw)) fail(400, 'eval_invalid_status', 'status');
  return raw as EvalTaskStatus;
}

/**
 * Super-admin API for the evaluation task bank. It is platform infrastructure for RSI, so it is
 * deliberately not exposed to project actors; project owners read results through the console later.
 */
export function evalApi(store: Store, user: Actor, method: string, url: URL, input: Json): Json | undefined {
  const path = url.pathname;
  if (path !== '/api/eval' && !path.startsWith('/api/eval/')) return undefined;
  superAdmin(user);

  if (path === '/api/eval/sets') {
    if (method === 'GET') {
      const repositoryId = url.searchParams.get('repository_id') ?? undefined;
      const result = listEvalSets(store, {
        repositoryId,
        offset: page(url.searchParams.get('offset'), 0, 1_000_000),
        limit: page(url.searchParams.get('limit'), 50, 100),
      });
      return result as unknown as Json;
    }
    if (method === 'POST') return createEvalSet(store, input, user.id) as unknown as Json;
    return fail(405, 'method_not_allowed');
  }

  const tasks = setTasksRoute.exec(path);
  if (tasks) {
    if (method === 'GET') {
      return listEvalTasks(store, tasks[1]!, {
        split: splitParam(url.searchParams.get('split')),
        status: statusParam(url.searchParams.get('status')),
        offset: page(url.searchParams.get('offset'), 0, 1_000_000),
        limit: page(url.searchParams.get('limit'), 50, 200),
      }) as unknown as Json;
    }
    if (method === 'POST') return createEvalTask(store, tasks[1]!, input, user.id) as unknown as Json;
    return fail(405, 'method_not_allowed');
  }

  const set = setRoute.exec(path);
  if (set) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return getEvalSet(store, set[1]!) as unknown as Json;
  }

  if (path === '/api/eval/tasks/import') {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    return importEvalTaskFromHistory(store, input, user.id) as unknown as Json;
  }

  const retire = taskRetireRoute.exec(path);
  if (retire) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    return { task: retireEvalTask(store, retire[1]!, user.id) } as unknown as Json;
  }

  const task = taskRoute.exec(path);
  if (task) {
    if (method === 'GET') return getEvalTask(store, task[1]!) as unknown as Json;
    if (method === 'PATCH') return updateEvalTask(store, task[1]!, input as Record<string, unknown>, user.id) as unknown as Json;
    return fail(405, 'method_not_allowed');
  }

  return fail(404, 'not_found');
}

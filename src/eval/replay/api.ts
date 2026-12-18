import type { Store } from '../../storage/database.js';
import { superAdmin, type Actor } from '../../app/auth.js';
import { evalPrReplayEnabled } from '../../app/settings.js';
import { fail, type Json } from '../../core/security.js';
import {
  cancelReplayRun,
  createReplayRun,
  getReplayReport,
  getReplayResult,
  getReplayRun,
  listReplayRuns,
  startReplayRun,
  type ReplayApiOptions,
} from './run-service.js';

const runsRoute = /^\/api\/eval\/replay-runs$/;
const runRoute = /^\/api\/eval\/replay-runs\/([A-Za-z0-9_-]{1,120})$/;
const startRoute = /^\/api\/eval\/replay-runs\/([A-Za-z0-9_-]{1,120})\/start$/;
const cancelRoute = /^\/api\/eval\/replay-runs\/([A-Za-z0-9_-]{1,120})\/cancel$/;
const reportRoute = /^\/api\/eval\/replay-runs\/([A-Za-z0-9_-]{1,120})\/report$/;
const resultRoute = /^\/api\/eval\/replay-results\/([A-Za-z0-9_-]{1,120})$/;

function page(raw: string | null, fallback: number, max: number): number {
  if (raw === null || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) fail(400, 'invalid_pagination');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > max) fail(400, 'invalid_pagination');
  return value;
}

/**
 * Super-admin API for real PR diff replay evaluation (#48 S1a). Every route fails closed with
 * 409 `eval_pr_replay_disabled` while the `eval.pr_replay` platform switch is off; non-super-admins
 * get 403 first and learn nothing about the feature. Nothing here changes the pre-existing
 * `/api/eval/*` task-bank/run routes.
 */
export async function replayApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
  options: ReplayApiOptions = {},
): Promise<Json | undefined> {
  const path = url.pathname;
  if (!path.startsWith('/api/eval/replay-')) return undefined;
  superAdmin(user);
  if (!evalPrReplayEnabled(store)) fail(409, 'eval_pr_replay_disabled');

  if (runsRoute.test(path)) {
    if (method === 'GET') {
      return await listReplayRuns(store, {
        repositoryId: url.searchParams.get('repository_id') ?? undefined,
        setId: url.searchParams.get('set_id') ?? undefined,
        offset: page(url.searchParams.get('offset'), 0, 1_000_000),
        limit: page(url.searchParams.get('limit'), 50, 100),
      }) as unknown as Json;
    }
    if (method === 'POST') {
      return await createReplayRun(store, input as { set_id?: unknown; model_id?: unknown; split?: unknown; target?: unknown }, user.id) as unknown as Json;
    }
    return fail(405, 'method_not_allowed');
  }

  const start = startRoute.exec(path);
  if (start) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    return await startReplayRun(store, start[1]!, user.id, options) as unknown as Json;
  }
  const cancel = cancelRoute.exec(path);
  if (cancel) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    return await cancelReplayRun(store, cancel[1]!, user.id) as unknown as Json;
  }
  const report = reportRoute.exec(path);
  if (report) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return await getReplayReport(store, report[1]!) as unknown as Json;
  }
  const run = runRoute.exec(path);
  if (run) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return await getReplayRun(store, run[1]!) as unknown as Json;
  }
  const result = resultRoute.exec(path);
  if (result) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return await getReplayResult(store, result[1]!) as unknown as Json;
  }
  return fail(404, 'not_found');
}

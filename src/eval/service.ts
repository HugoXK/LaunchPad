import type { Row, Store } from '../storage/database.js';
import { fail, randomId, type Json } from '../core/security.js';
import {
  EVAL_SET_DESCRIPTION_MAX,
  EVAL_SET_NAME_MAX,
  EVAL_TASK_CONTEXT_MAX_BYTES,
  EVAL_TASK_EXPECTED_MAX_BYTES,
  EVAL_TASK_PROMPT_MAX,
  EVAL_TASK_TITLE_MAX,
  evalAllowedPaths,
  evalJsonObject,
  evalTags,
  evalVerify,
  evalTaskKey,
  evalText,
  parseEvalSource,
  parseEvalSplit,
  toEvalSetSummary,
  toEvalTaskDetail,
  toEvalTaskSummary,
  type EvalSetSummary,
  type EvalSplit,
  type EvalTaskStatus,
  type EvalTaskSummary,
  type EvalTaskDetail,
} from './storage.js';

const nowIso = () => new Date().toISOString();

function requireRepository(store: Store, repositoryId: unknown): string {
  if (typeof repositoryId !== 'string' || !repositoryId || repositoryId.includes('\0')) fail(400, 'eval_invalid_repository', 'repository_id');
  const id = repositoryId as string;
  if (!store.get('SELECT 1 FROM repositories WHERE id=?', id)) fail(404, 'repository_not_found', 'repository_id');
  return id;
}

export function createEvalSet(
  store: Store,
  input: { repository_id?: unknown; name?: unknown; description?: unknown },
  actor: string,
): EvalSetSummary {
  const repositoryId = requireRepository(store, input.repository_id);
  const name = evalText(input.name, 'name', EVAL_SET_NAME_MAX);
  const description = input.description === undefined || input.description === null
    ? ''
    : (typeof input.description === 'string' && input.description.length <= EVAL_SET_DESCRIPTION_MAX && !input.description.includes('\0')
      ? input.description
      : fail(400, 'eval_invalid_description', 'description'));
  const id = randomId();
  store.transaction(() => {
    store.run(
      'INSERT INTO eval_sets(id,repository_id,name,description,created_at,created_by) VALUES(?,?,?,?,?,?)',
      id, repositoryId, name, description, nowIso(), actor,
    );
    store.audit(actor, 'eval.set_created', id, repositoryId);
  });
  return getEvalSet(store, id);
}

export function getEvalSet(store: Store, id: string): EvalSetSummary {
  const row = store.get('SELECT * FROM eval_sets WHERE id=?', id);
  if (!row) fail(404, 'eval_set_not_found', 'id');
  return toEvalSetSummary(store, row!);
}

export function listEvalSets(
  store: Store,
  options: { repositoryId?: string; offset?: number; limit?: number } = {},
): { sets: EvalSetSummary[]; total: number; next_offset: number | null } {
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const where = options.repositoryId ? 'WHERE repository_id=?' : '';
  const args = options.repositoryId ? [options.repositoryId!] : [];
  const total = Number(store.get(`SELECT count(*) n FROM eval_sets ${where}`, ...args)?.n ?? 0);
  const rows = store.all(`SELECT * FROM eval_sets ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, ...args, limit, offset);
  const sets = rows.map(row => toEvalSetSummary(store, row));
  return { sets, total, next_offset: offset + sets.length < total ? offset + sets.length : null };
}

function insertTask(
  store: Store,
  set: Row,
  input: {
    split: EvalSplit; title: string; prompt: string; context: Json; expected: Json;
    allowedPaths: string[]; verify: { name: string; command: string; timeout: number }[];
    source: string; sourceRef: string | null; tags: string[];
  },
  actor: string,
): string {
  const id = randomId();
  const key = evalTaskKey(input.prompt);
  if (store.get('SELECT 1 FROM eval_tasks WHERE set_id=? AND task_key=?', set.id, key)) fail(409, 'eval_task_exists', 'prompt');
  store.run(
    `INSERT INTO eval_tasks(id,set_id,repository_id,split,task_key,title,prompt,context,expected,allowed_paths,verify,source,source_ref,tags,status,created_at,created_by)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, set.id, set.repository_id, input.split, key, input.title, input.prompt,
    JSON.stringify(input.context), JSON.stringify(input.expected),
    JSON.stringify(input.allowedPaths), JSON.stringify(input.verify),
    input.source, input.sourceRef,
    JSON.stringify(input.tags), 'active', nowIso(), actor,
  );
  store.audit(actor, 'eval.task_created', id, String(set.repository_id));
  return id;
}

export function createEvalTask(
  store: Store,
  setId: string,
  input: {
    split?: unknown;
    title?: unknown;
    prompt?: unknown;
    context?: unknown;
    expected?: unknown;
    allowed_paths?: unknown;
    verify?: unknown;
    tags?: unknown;
  },
  actor: string,
): EvalTaskDetail {
  const set = store.get('SELECT * FROM eval_sets WHERE id=?', setId);
  if (!set) fail(404, 'eval_set_not_found', 'set_id');
  const split = parseEvalSplit(input.split);
  const title = evalText(input.title, 'title', EVAL_TASK_TITLE_MAX);
  const prompt = evalText(input.prompt, 'prompt', EVAL_TASK_PROMPT_MAX);
  const context = evalJsonObject(input.context, 'context', EVAL_TASK_CONTEXT_MAX_BYTES);
  const expected = evalJsonObject(input.expected ?? {}, 'expected', EVAL_TASK_EXPECTED_MAX_BYTES);
  const allowedPaths = evalAllowedPaths(input.allowed_paths);
  const verify = evalVerify(input.verify);
  const tags = evalTags(input.tags);
  return store.transaction(() => {
    const id = insertTask(store, set!, { split, title, prompt, context, expected, allowedPaths, verify, source: 'manual', sourceRef: null, tags }, actor);
    return getEvalTask(store, id);
  });
}

export function listEvalTasks(
  store: Store,
  setId: string,
  options: { split?: EvalSplit; status?: EvalTaskStatus; offset?: number; limit?: number } = {},
): { tasks: EvalTaskSummary[]; total: number; next_offset: number | null } {
  if (!store.get('SELECT 1 FROM eval_sets WHERE id=?', setId)) fail(404, 'eval_set_not_found', 'set_id');
  const clauses = ['set_id=?'];
  const args: unknown[] = [setId];
  if (options.split) { clauses.push('split=?'); args.push(options.split); }
  if (options.status) { clauses.push('status=?'); args.push(options.status); }
  const where = clauses.join(' AND ');
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const total = Number(store.get(`SELECT count(*) n FROM eval_tasks WHERE ${where}`, ...(args as any[]))?.n ?? 0);
  const rows = store.all(`SELECT * FROM eval_tasks WHERE ${where} ORDER BY created_at, id LIMIT ? OFFSET ?`, ...(args as any[]), limit, offset);
  const tasks = rows.map(toEvalTaskSummary);
  return { tasks, total, next_offset: offset + tasks.length < total ? offset + tasks.length : null };
}

/** Detail view: the only read that includes the benchmark-private `expected` payload. */
export function getEvalTask(store: Store, id: string): EvalTaskDetail {
  const row = store.get('SELECT * FROM eval_tasks WHERE id=?', id);
  if (!row) fail(404, 'eval_task_not_found', 'id');
  return toEvalTaskDetail(row!);
}

export function retireEvalTask(store: Store, id: string, actor: string): EvalTaskSummary {
  const row = store.get('SELECT * FROM eval_tasks WHERE id=?', id);
  if (!row) fail(404, 'eval_task_not_found', 'id');
  if (String(row!.status) !== 'retired') {
    store.transaction(() => {
      store.run("UPDATE eval_tasks SET status='retired' WHERE id=?", id);
      store.audit(actor, 'eval.task_retired', id, String(row!.repository_id));
    });
  }
  return toEvalTaskSummary(store.get('SELECT * FROM eval_tasks WHERE id=?', id)!);
}

/**
 * Edits the benchmark-private parts of a task. Imported history copies only what happened, so this is the
 * one path that lets a human complete or correct `expected`. The split is fixed: moving a task between
 * splits would leak a validation prompt into the test set. A changed prompt recomputes the content key so
 * the set-wide one-prompt-one-split invariant still holds.
 */
export function updateEvalTask(
  store: Store,
  id: string,
  input: {
    title?: unknown; prompt?: unknown; context?: unknown; expected?: unknown;
    allowed_paths?: unknown; verify?: unknown; tags?: unknown;
  },
  actor: string,
): EvalTaskDetail {
  const row = store.get('SELECT * FROM eval_tasks WHERE id=?', id);
  if (!row) fail(404, 'eval_task_not_found', 'id');
  if (String(row!.status) !== 'active') fail(409, 'eval_task_retired', 'id');
  // The split is fixed for the life of a task; silently ignoring it would let a caller believe it moved.
  for (const key of Object.keys(input)) {
    if (!['title', 'prompt', 'context', 'expected', 'allowed_paths', 'verify', 'tags'].includes(key)) fail(400, 'eval_task_field_unsupported', key);
  }
  // A running plan scores the task content CO-RSI already froze: `verify` commands, allowed paths and
  // private expectations. Editing it now would grade new content under the old plan, so freeze it.
  const planned = store.get(
    "SELECT 1 FROM eval_runs WHERE status='running' AND EXISTS (SELECT 1 FROM json_each(planned_tasks) p WHERE p.value=?) LIMIT 1",
    id,
  );
  if (planned) fail(409, 'eval_task_in_running_run', 'id');
  const title = input.title === undefined ? String(row!.title) : evalText(input.title, 'title', EVAL_TASK_TITLE_MAX);
  const prompt = input.prompt === undefined ? String(row!.prompt) : evalText(input.prompt, 'prompt', EVAL_TASK_PROMPT_MAX);
  const context = input.context === undefined
    ? parseStoredJson(String(row!.context ?? '{}'))
    : evalJsonObject(input.context, 'context', EVAL_TASK_CONTEXT_MAX_BYTES);
  const expected = input.expected === undefined
    ? parseStoredJson(String(row!.expected ?? '{}'))
    : evalJsonObject(input.expected, 'expected', EVAL_TASK_EXPECTED_MAX_BYTES);
  const allowedPaths = input.allowed_paths === undefined
    ? JSON.parse(String(row!.allowed_paths ?? '[]')) as string[]
    : evalAllowedPaths(input.allowed_paths);
  const verify = input.verify === undefined
    ? JSON.parse(String(row!.verify ?? '[]')) as { name: string; command: string; timeout: number }[]
    : evalVerify(input.verify);
  const tags = input.tags === undefined ? JSON.parse(String(row!.tags ?? '[]')) as string[] : evalTags(input.tags);
  const key = evalTaskKey(prompt);
  if (key !== String(row!.task_key) && store.get('SELECT 1 FROM eval_tasks WHERE set_id=? AND task_key=? AND id<>?', String(row!.set_id), key, id)) {
    fail(409, 'eval_task_exists', 'prompt');
  }
  store.transaction(() => {
    store.run(
      'UPDATE eval_tasks SET task_key=?,title=?,prompt=?,context=?,expected=?,allowed_paths=?,verify=?,tags=? WHERE id=?',
      key, title, prompt, JSON.stringify(context), JSON.stringify(expected),
      JSON.stringify(allowedPaths), JSON.stringify(verify), JSON.stringify(tags), id,
    );
    store.audit(actor, 'eval.task_updated', id, String(row!.repository_id));
  });
  return getEvalTask(store, id);
}

function parseStoredJson(value: string): Json {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Seeds the bank from one completed task. The caller still supplies `expected`: the platform records
 * what happened, not what should have happened, so the answer stays a human-verified benchmark artifact.
 */
export function importEvalTaskFromHistory(
  store: Store,
  input: {
    set_id?: unknown;
    split?: unknown;
    task_id?: unknown;
    expected?: unknown;
    allowed_paths?: unknown;
    verify?: unknown;
    prompt?: unknown;
    title?: unknown;
    tags?: unknown;
  },
  actor: string,
): EvalTaskDetail {
  if (typeof input.set_id !== 'string' || !input.set_id) fail(400, 'eval_invalid_set_id', 'set_id');
  const setId = input.set_id as string;
  const set = store.get('SELECT * FROM eval_sets WHERE id=?', setId);
  if (!set) fail(404, 'eval_set_not_found', 'set_id');
  if (typeof input.task_id !== 'string' || !input.task_id) fail(400, 'eval_invalid_task_id', 'task_id');
  const taskId = input.task_id as string;
  const task = store.get('SELECT id,repository_id,kind,summary FROM tasks WHERE id=?', taskId);
  if (!task) fail(404, 'task_not_found', 'task_id');
  if (String(task!.repository_id) !== String(set!.repository_id)) fail(400, 'eval_task_repository_mismatch', 'task_id');
  const record = store.get('SELECT contract FROM task_records WHERE task_id=?', taskId);
  let goal = '';
  if (record?.contract) {
    try {
      const contract = JSON.parse(String(record.contract));
      if (typeof contract?.goal === 'string') goal = contract.goal;
    } catch { /* fall back to the task summary */ }
  }
  const split = parseEvalSplit(input.split);
  const prompt = input.prompt === undefined
    ? (goal.trim() || String(task!.summary ?? ''))
    : evalText(input.prompt, 'prompt', EVAL_TASK_PROMPT_MAX);
  const title = input.title === undefined ? String(task!.summary ?? 'Imported task').slice(0, EVAL_TASK_TITLE_MAX) : evalText(input.title, 'title', EVAL_TASK_TITLE_MAX);
  const expected = evalJsonObject(input.expected ?? {}, 'expected', EVAL_TASK_EXPECTED_MAX_BYTES);
  const tags = evalTags(input.tags);
  return store.transaction(() => {
    const id = insertTask(store, set!, {
      split,
      title,
      prompt: evalText(prompt, 'prompt', EVAL_TASK_PROMPT_MAX),
      context: { kind: String(task!.kind ?? ''), task_id: taskId },
      expected,
      allowedPaths: evalAllowedPaths(input.allowed_paths),
      verify: evalVerify(input.verify),
      source: parseEvalSource('task_history'),
      sourceRef: 'tasks:' + taskId,
      tags,
    }, actor);
    return getEvalTask(store, id);
  });
}

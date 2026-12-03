import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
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
} from '../../../../dist/eval/service.js';

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eval-bank-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'control.sqlite');
}

function seedRepository(store, id = 'repo-1') {
  store.run("INSERT INTO accounts(id,name,type,credentials,created_at) VALUES(?,?,?,'{}',?)", 'acct-1', 'acct', 'github_app', new Date().toISOString());
  store.run('INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', id, 'owner/' + id, 'owner-1', 'acct-1');
  return id;
}

test('creates and lists evaluation sets for one repository', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);

  const created = createEvalSet(store, { repository_id: repositoryId, name: 'Triage bank' }, 'admin');
  assert.equal(created.repository_id, repositoryId);
  assert.deepEqual(created.task_counts, { train: 0, validation: 0, test: 0 });

  const listed = listEvalSets(store, { repositoryId });
  assert.equal(listed.total, 1);
  assert.equal(listed.sets[0].id, created.id);
  assert.equal(getEvalSet(store, created.id).name, 'Triage bank');
});

test('rejects a set for a repository that does not exist', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  assert.throws(() => createEvalSet(store, { repository_id: 'missing', name: 'x' }, 'admin'), /repository_not_found/);
});

test('task lists hide the expected payload while detail keeps it', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');

  const task = createEvalTask(store, set.id, {
    split: 'validation',
    title: 'Fix build',
    prompt: 'Fix the failing build',
    context: { kind: 'issue' },
    expected: { ok: true },
    tags: ['ci'],
  }, 'admin');

  const listed = listEvalTasks(store, set.id, { split: 'validation' });
  assert.equal(listed.total, 1);
  assert.equal('expected' in listed.tasks[0], false);
  assert.deepEqual(getEvalTask(store, task.id).expected, { ok: true });
  assert.deepEqual(getEvalSet(store, set.id).task_counts, { train: 0, validation: 1, test: 0 });
});

test('one prompt can only occupy one split inside a set', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');

  createEvalTask(store, set.id, { split: 'validation', title: 'A', prompt: 'same prompt' }, 'admin');
  assert.throws(
    () => createEvalTask(store, set.id, { split: 'test', title: 'B', prompt: 'same prompt' }, 'admin'),
    /eval_task_exists/,
  );
});

test('retired tasks stay readable but drop out of active counts', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');
  const task = createEvalTask(store, set.id, { split: 'train', title: 'A', prompt: 'p' }, 'admin');

  assert.equal(retireEvalTask(store, task.id, 'admin').status, 'retired');
  assert.equal(getEvalTask(store, task.id).status, 'retired');
  assert.deepEqual(getEvalSet(store, set.id).task_counts, { train: 0, validation: 0, test: 0 });
  assert.equal(listEvalTasks(store, set.id, { status: 'retired' }).total, 1);
});

test('imports a completed task as one human-verified benchmark item', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');
  store.run('INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES(?,?,?,?,?)',
    'task-1', repositoryId, 'task.request', 'completed', 'Fix the failing build');

  const imported = importEvalTaskFromHistory(store, {
    set_id: set.id,
    split: 'validation',
    task_id: 'task-1',
    expected: { tests: ['npm run check'] },
  }, 'admin');

  assert.equal(imported.source, 'task_history');
  assert.equal(imported.source_ref, 'tasks:task-1');
  assert.equal(imported.prompt, 'Fix the failing build');
  assert.deepEqual(imported.expected, { tests: ['npm run check'] });

  assert.throws(
    () => importEvalTaskFromHistory(store, { set_id: set.id, split: 'test', task_id: 'task-1', expected: {} }, 'admin'),
    /eval_task_exists/,
  );
});

test('an imported task can be completed and corrected after import', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');
  store.run('INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES(?,?,?,?,?)',
    'task-1', repositoryId, 'task.request', 'completed', 'Fix the failing build');

  const imported = importEvalTaskFromHistory(store, { set_id: set.id, split: 'validation', task_id: 'task-1' }, 'admin');
  assert.deepEqual(imported.expected, {});

  const updated = updateEvalTask(store, imported.id, {
    expected: { tests: ['npm run check'] },
    title: 'Fix build (verified)',
    tags: ['ci'],
  }, 'admin');
  assert.deepEqual(updated.expected, { tests: ['npm run check'] });
  assert.equal(updated.title, 'Fix build (verified)');
  assert.deepEqual(updated.tags, ['ci']);
  assert.deepEqual(getEvalTask(store, imported.id).expected, { tests: ['npm run check'] });
  assert.equal('expected' in listEvalTasks(store, set.id).tasks[0], false);
});

test('editing a prompt cannot smuggle the same question into another split', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');
  const validation = createEvalTask(store, set.id, { split: 'validation', title: 'A', prompt: 'same prompt' }, 'admin');
  const test = createEvalTask(store, set.id, { split: 'test', title: 'B', prompt: 'other prompt' }, 'admin');

  assert.throws(() => updateEvalTask(store, test.id, { prompt: 'same prompt' }, 'admin'), /eval_task_exists/);
  assert.equal(getEvalTask(store, test.id).prompt, 'other prompt');
  assert.equal(updateEvalTask(store, validation.id, { prompt: 'refined prompt' }, 'admin').prompt, 'refined prompt');
});

test('the same prompt from history and from hand entry is one identity', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');
  store.run('INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES(?,?,?,?,?)',
    'task-1', repositoryId, 'task.request', 'completed', 'Fix the failing build');
  store.run('INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES(?,?,?,?,?)',
    'task-2', repositoryId, 'task.request', 'completed', 'Fix the failing build');

  importEvalTaskFromHistory(store, { set_id: set.id, split: 'validation', task_id: 'task-1', prompt: 'same prompt' }, 'admin');
  assert.throws(
    () => importEvalTaskFromHistory(store, { set_id: set.id, split: 'test', task_id: 'task-2', prompt: 'same prompt' }, 'admin'),
    /eval_task_exists/,
  );
  assert.throws(
    () => createEvalTask(store, set.id, { split: 'test', title: 'Manual', prompt: 'same prompt' }, 'admin'),
    /eval_task_exists/,
  );
});

test('a retired task cannot be edited back into the bank', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');
  const task = createEvalTask(store, set.id, { split: 'train', title: 'A', prompt: 'p' }, 'admin');
  retireEvalTask(store, task.id, 'admin');
  assert.throws(() => updateEvalTask(store, task.id, { expected: { ok: true } }, 'admin'), /eval_task_retired/);
});

test('a task carries the allowed paths and verification commands the grader runs', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');

  const task = createEvalTask(store, set.id, {
    split: 'validation',
    title: 'Fix build',
    prompt: 'Fix it',
    allowed_paths: ['src/**', 'package.json'],
    verify: [{ name: 'unit', command: 'npm test', timeout: 120 }],
  }, 'admin');
  const listed = listEvalTasks(store, set.id, { split: 'validation' }).tasks[0];
  assert.deepEqual(listed.allowed_paths, ['src/**', 'package.json']);
  assert.deepEqual(listed.verify, [{ name: 'unit', command: 'npm test', timeout: 120 }]);
  assert.equal('expected' in listed, false);

  const updated = updateEvalTask(store, task.id, {
    allowed_paths: ['docs/**'],
    verify: [{ name: 'lint', command: 'npm run lint' }],
  }, 'admin');
  assert.deepEqual(updated.allowed_paths, ['docs/**']);
  assert.deepEqual(updated.verify, [{ name: 'lint', command: 'npm run lint', timeout: 300 }]);
  assert.deepEqual(getEvalTask(store, task.id).verify, updated.verify);
});

test('a task rejects paths that could escape its workspace', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');

  for (const path of ['../AGENTS.md', '/etc/passwd', 'src//a.ts', 'src/./a.ts', 'src\\a.ts', '']) {
    assert.throws(
      () => createEvalTask(store, set.id, { split: 'validation', title: 'A', prompt: 'p', allowed_paths: [path] }, 'admin'),
      /eval_invalid_allowed_paths/,
    );
  }
  assert.throws(
    () => createEvalTask(store, set.id, { split: 'validation', title: 'A', prompt: 'p', verify: [{ name: 'x', command: 'y', timeout: 0 }] }, 'admin'),
    /eval_invalid_verify/,
  );
  assert.throws(
    () => createEvalTask(store, set.id, { split: 'validation', title: 'A', prompt: 'p', verify: [{ name: 'x', command: 'y', extra: 1 }] }, 'admin'),
    /eval_invalid_verify/,
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
import { createEvalSet, createEvalTask, updateEvalTask } from '../../../../dist/eval/service.js';
import {
  createEvalRun,
  evalBudgetLimits,
  finalizeEvalRun,
  getEvalRun,
  listEvalRuns,
  recordEvalResult,
  recordEvalUsage,
  setEvalBudgetLimits,
} from '../../../../dist/eval/runs.js';
import { executeEvalRun, prepareEvalRun } from '../../../../dist/eval/rsi.js';

function workdir(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eval-runs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function database(t) {
  return join(workdir(t), 'control.sqlite');
}

function seedRepository(store, id = 'repo-1') {
  store.run("INSERT INTO accounts(id,name,type,credentials,created_at) VALUES(?,?,?,'{}',?)", 'acct-1', 'acct', 'github_app', new Date().toISOString());
  store.run('INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', id, 'owner/' + id, 'owner-1', 'acct-1');
  return id;
}

function target(overrides = {}) {
  return {
    files: {
      'AGENTS.md': '# Role\n\nAnswer with a unified diff.\n',
      'skills/fix/SKILL.md': '# Fix\n',
    },
    scope: { editable: ['AGENTS.md', 'skills/**'], no_access: ['.git/**'] },
    ...overrides,
  };
}

function seedBank(store, count = 2) {
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'RSI bank' }, 'admin');
  const tasks = [];
  for (let index = 0; index < count; index += 1) {
    tasks.push(createEvalTask(store, set.id, {
      split: 'validation',
      title: 'Task ' + index,
      prompt: 'Fix failure ' + index,
      expected: { files: { 'src/a.ts': 'ok' } },
      allowed_paths: ['src/**'],
      verify: [{ name: 'unit', command: 'npm test', timeout: 60 }],
    }, 'admin'));
  }
  return { repositoryId, set, tasks, first: tasks[0] };
}

test('creates a run that freezes its tasks, bundle and scope', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set, tasks } = seedBank(store);

  const created = createEvalRun(store, { set_id: set.id, split: 'validation', target: target() }, 'admin');
  const plannedIds = tasks.map(task => task.id).sort();
  assert.deepEqual(created.run.planned_task_ids, plannedIds);
  assert.equal(created.run.status, 'running');
  assert.equal(created.run.target.scope.editable[0], 'AGENTS.md');
  assert.equal(created.run.rsi_run_id, null);
  assert.equal(created.run.runtime_id, null);
  assert.deepEqual(created.summary, {
    planned: 2, graded: 0, failure_scored: 0, errors: 0, cancelled: 0, not_started: 2,
    complete: false, valid: 0, coverage: 0,
    metrics: { correct: null, tokens: null }, runtime_id: null,
  });

  // A task created after the run exists must not change what this run plans to measure.
  createEvalTask(store, set.id, { split: 'validation', title: 'later', prompt: 'later' }, 'admin');
  assert.deepEqual(getEvalRun(store, created.run.id).run.planned_task_ids, plannedIds);
  assert.deepEqual(listEvalRuns(store, { setId: set.id }).runs.map(run => run.id), [created.run.id]);
});

test('rejects a bundle that could escape its workspace or omit instructions', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set } = seedBank(store, 1);

  assert.throws(() => createEvalRun(store, { set_id: set.id, target: { files: {} } }, 'admin'), /eval_invalid_target/);
  assert.throws(() => createEvalRun(store, {
    set_id: set.id,
    target: { files: { '../AGENTS.md': 'x' } },
  }, 'admin'), /eval_invalid_target/);
  assert.throws(() => createEvalRun(store, {
    set_id: set.id,
    target: { files: { 'skills/SKILL.md': 'x' } },
  }, 'admin'), /eval_target_missing_agents/);
  assert.throws(() => createEvalRun(store, {
    set_id: set.id,
    target: { ...target(), extra: true },
  }, 'admin'), /eval_invalid_target/);
  assert.throws(() => createEvalRun(store, {
    set_id: set.id,
    target: { ...target(), scope: { editable: [] } },
  }, 'admin'), /eval_invalid_target/);
});

test('a split with no active task cannot open a run', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set } = seedBank(store, 1);
  assert.throws(() => createEvalRun(store, { set_id: set.id, split: 'test', target: target() }, 'admin'), /eval_run_no_tasks/);
});

test('prepares the sidecar spec and the frozen split file', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set, tasks } = seedBank(store);
  const root = workdir(t);
  const { run } = createEvalRun(store, { set_id: set.id, split: 'validation', target: target() }, 'admin');

  const job = prepareEvalRun(store, run, root);
  const spec = JSON.parse(readFileSync(job.specPath, 'utf8'));
  assert.equal(spec.mode, 'evaluate');
  assert.equal(spec.run_id, run.id);
  assert.equal(spec.workspace, job.workspace);
  assert.deepEqual(spec.loop, { max_attempts: 0 });
  assert.deepEqual(spec.evaluation, { repetitions: 1 });
  assert.deepEqual(spec.scope.editable, ['AGENTS.md', 'skills/**']);
  assert.equal(readFileSync(join(job.workspace, 'AGENTS.md'), 'utf8').includes('# Role'), true);

  const split = JSON.parse(readFileSync(job.splitPath, 'utf8'));
  assert.deepEqual(split.map(task => task.task_id).sort(), tasks.map(task => task.id).sort());
  assert.deepEqual(split[0].allowed_paths, ['src/**']);
  assert.deepEqual(split[0].verify, [{ name: 'unit', command: 'npm test', timeout: 60 }]);
  assert.deepEqual(split[0].expected, { files: { 'src/a.ts': 'ok' } });
  assert.equal('expected' in split[1], true);
});

test('executes a run through the sidecar and projects its report', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set, tasks } = seedBank(store);
  const root = workdir(t);
  const { run } = createEvalRun(store, { set_id: set.id, split: 'validation', target: target() }, 'admin');

  let called = 0;
  const runner = async job => {
    called += 1;
    assert.equal(job.timeoutMs, 90_000);
    const spec = JSON.parse(readFileSync(job.specPath, 'utf8'));
    assert.equal(spec.mode, 'evaluate');
    assert.equal(splitLength(job.splitPath), 2);
    return {
      schema_version: 1,
      run_id: 'rsi-run-1',
      runtime_id: 'runtime-1',
      status: 'stopped',
      complete_read: true,
      per_task: [
        { task_id: tasks[0].id, split: 'val', status: 'graded', scores: { correct: 0.75, tokens: 120 } },
        { task_id: tasks[1].id, split: 'val', status: 'error', scores: {}, failures: ['boom'] },
      ],
    };
  };

  return executeEvalRun(store, run.id, { root, runner, timeoutMs: 90_000 }).then(result => {
    assert.equal(called, 1);
    assert.equal(result.run.status, 'completed');
    assert.equal(result.run.rsi_run_id, 'rsi-run-1');
    assert.equal(result.run.runtime_id, 'runtime-1');
    assert.equal(result.summary.complete, true);
    assert.equal(result.summary.graded, 1);
    assert.equal(result.summary.errors, 1);
    assert.equal(result.summary.coverage, 0.5);
    // The planned denominator keeps an unfinished task from inflating the mean.
    assert.deepEqual(result.summary.metrics, { correct: 0.375, tokens: 60 });
    assert.equal(result.summary.runtime_id, 'runtime-1');
    assert.deepEqual(result.results.map(row => row.status).sort(), ['error', 'graded']);
    // The graded task's tokens are charged against the repository's day budget.
    assert.equal(result.usage.calls, 0);
    const day = Math.floor(Date.now() / 86_400_000);
    assert.equal(Number(store.get('SELECT tokens FROM eval_budgets WHERE repository_id=? AND day=?', result.run.repository_id, day).tokens), 120);
  });
});

function splitLength(path) {
  return JSON.parse(readFileSync(path, 'utf8')).length;
}

test('a graded task with an unusable score becomes an error, never a pass', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set, tasks } = seedBank(store, 1);
  const root = workdir(t);
  const { run } = createEvalRun(store, { set_id: set.id, target: target() }, 'admin');

  return executeEvalRun(store, run.id, {
    root,
    timeoutMs: 1_000,
    runner: async () => ({
      run_id: 'rsi-run-2',
      status: 'stopped',
      complete_read: true,
      per_task: [{ task_id: tasks[0].id, status: 'graded', scores: { correct: 7 } }],
    }),
  }).then(result => {
    assert.equal(result.run.status, 'completed');
    assert.equal(result.summary.graded, 0);
    assert.equal(result.summary.errors, 1);
    assert.deepEqual(result.results[0].failures, ['eval_invalid_score']);
  });
});

test('an incomplete sidecar run fails the ledger without inventing scores', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set } = seedBank(store, 1);
  const root = workdir(t);
  const { run } = createEvalRun(store, { set_id: set.id, target: target() }, 'admin');

  return executeEvalRun(store, run.id, {
    root,
    timeoutMs: 1_000,
    runner: async () => ({ status: 'prepared', complete_read: false, per_task: [] }),
  }).then(result => {
    assert.equal(result.run.status, 'failed');
    assert.match(result.run.failure_reason, /prepared/);
    assert.equal(result.results.length, 0);
    assert.equal(result.summary.graded, 0);
  });
});

test('a runner that throws closes the run as failed with its reason', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set } = seedBank(store, 1);
  const root = workdir(t);
  const { run } = createEvalRun(store, { set_id: set.id, target: target() }, 'admin');

  return executeEvalRun(store, run.id, {
    root,
    timeoutMs: 1_000,
    runner: async () => { throw new Error('sidecar exited 1'); },
  }).then(result => {
    assert.equal(result.run.status, 'failed');
    assert.match(result.run.failure_reason, /sidecar exited 1/);
  });
});

test('executing a closed run is rejected', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set } = seedBank(store, 1);
  const root = workdir(t);
  const { run } = createEvalRun(store, { set_id: set.id, target: target() }, 'admin');
  finalizeEvalRun(store, run.id, 'cancelled', 'admin');

  return assert.rejects(
    () => executeEvalRun(store, run.id, { root, timeoutMs: 1_000, runner: async () => { throw new Error('unused'); } }),
    /eval_run_closed/,
  );
});

test('result writes only accept a planned, correctly split, well formed score', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set, first, tasks } = seedBank(store);
  const { run } = createEvalRun(store, { set_id: set.id, target: target() }, 'admin');

  assert.throws(() => recordEvalResult(store, run.id, { task_id: first.id, status: 'graded' }), /eval_invalid_correct/);
  assert.throws(() => recordEvalResult(store, run.id, { task_id: first.id, status: 'graded', scores: { correct: 2 } }), /eval_invalid_correct/);
  assert.throws(() => recordEvalResult(store, run.id, { task_id: first.id, status: 'graded', scores: { correct: 0.5, tokens: -1 } }), /eval_invalid_tokens/);
  assert.throws(() => recordEvalResult(store, run.id, { task_id: first.id, status: 'not_started', scores: { tokens: 5 } }), /eval_not_started_tokens/);
  assert.throws(() => recordEvalResult(store, run.id, { task_id: first.id, repetition: 1, status: 'graded', scores: { correct: 1 } }), /eval_repetition_unsupported/);
  assert.throws(() => recordEvalResult(store, run.id, { task_id: 'missing', status: 'graded', scores: { correct: 1 } }), /eval_task_not_found/);

  const testTask = createEvalTask(store, set.id, { split: 'test', title: 't', prompt: 't' }, 'admin');
  assert.throws(() => recordEvalResult(store, run.id, { task_id: testTask.id, status: 'graded', scores: { correct: 1 } }), /eval_split_mismatch/);
  assert.throws(() => recordEvalResult(store, run.id, { task_id: tasks[0].id, status: 'graded', scores: { correct: 1 }, failures: [''] }), /eval_invalid_failures/);

  const written = recordEvalResult(store, run.id, {
    task_id: first.id, status: 'graded', scores: { correct: 0.5, tokens: 10 }, duration_ms: 20,
  });
  assert.equal(written.scores.correct, 0.5);
  // Retrying the same sample is idempotent and only charges the token delta.
  recordEvalResult(store, run.id, { task_id: first.id, status: 'graded', scores: { correct: 1, tokens: 10 } });
  const day = Math.floor(Date.now() / 86_400_000);
  assert.equal(Number(store.get('SELECT tokens FROM eval_budgets WHERE repository_id=? AND day=?', run.repository_id, day).tokens), 10);

  finalizeEvalRun(store, run.id, 'completed', 'admin');
  assert.throws(() => recordEvalResult(store, run.id, { task_id: first.id, status: 'graded', scores: { correct: 1 } }), /eval_run_closed/);
  assert.throws(() => recordEvalUsage(store, run.id, { task_id: first.id, model_id: 'm' }), /eval_run_closed/);
});

test('usage rows accumulate as counters for one run', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set, first } = seedBank(store, 1);
  const { run } = createEvalRun(store, { set_id: set.id, target: target() }, 'admin');
  recordEvalUsage(store, run.id, { task_id: first.id, model_id: 'gpt', input_tokens: 10, output_tokens: 5, cost: 0.01 });
  recordEvalUsage(store, run.id, { task_id: first.id, model_id: 'gpt', input_tokens: 1, output_tokens: 2 });
  const view = getEvalRun(store, run.id);
  assert.deepEqual(view.usage, { calls: 2, input_tokens: 11, output_tokens: 7, cost: 0.01 });
  assert.throws(() => recordEvalUsage(store, run.id, { task_id: first.id, model_id: 'gpt', cost: -1 }), /eval_invalid_cost/);
});

test('daily budget limits gate new runs and token writes', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { repositoryId, set, first } = seedBank(store, 1);
  assert.equal(evalBudgetLimits(store, repositoryId).runs, 20);
  setEvalBudgetLimits(store, repositoryId, { runs: 1, tokens: 10 }, 'admin');
  const { run } = createEvalRun(store, { set_id: set.id, target: target() }, 'admin');
  assert.throws(() => createEvalRun(store, { set_id: set.id, target: target() }, 'admin'), /eval_budget_exhausted/);
  assert.throws(
    () => recordEvalResult(store, run.id, { task_id: first.id, status: 'graded', scores: { correct: 1, tokens: 11 } }),
    /eval_budget_exhausted/,
  );
  assert.equal(recordEvalResult(store, run.id, { task_id: first.id, status: 'graded', scores: { correct: 1, tokens: 10 } }).status, 'graded');
});

test('finalizing twice is idempotent but a different terminal state conflicts', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set } = seedBank(store, 1);
  const { run } = createEvalRun(store, { set_id: set.id, target: target() }, 'admin');
  assert.equal(finalizeEvalRun(store, run.id, 'failed', 'admin', 'boom').status, 'failed');
  assert.equal(finalizeEvalRun(store, run.id, 'failed', 'admin', 'other').failure_reason, 'boom');
  assert.throws(() => finalizeEvalRun(store, run.id, 'completed', 'admin'), /eval_run_closed/);
});

test('a task referenced by a running plan is frozen until the run closes', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set, first } = seedBank(store, 1);

  const { run } = createEvalRun(store, { set_id: set.id, target: target() }, 'admin');
  assert.throws(() => updateEvalTask(store, first.id, { prompt: 'changed' }, 'admin'), /eval_task_in_running_run/);
  finalizeEvalRun(store, run.id, 'cancelled', 'admin');
  assert.equal(updateEvalTask(store, first.id, { prompt: 'changed' }, 'admin').prompt, 'changed');
});

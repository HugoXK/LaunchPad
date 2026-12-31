import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { saveStewardAuthorization } from '../../../../dist/steward/authorizations.js';
import { registerStewardAction } from '../../../../dist/steward/execution.js';
import { STEWARD_TASK_MARKER } from '../../../../dist/steward/task-marker.js';
import { insertTask, updateTasks } from '../../../../dist/tasks/repo/tasks.js';

// A steward task as the task engine runs it (src/agent/engine.ts). The engine hands the steward's task entry its own guard,
// the one every other task is held to: a task cancelled while its action goes on writes nothing more.

const HEAD = 'a'.repeat(40);
// A write of a file of the head branch of pull request 7.
const file = key => ({ method: 'PUT', path: '/contents/src/new-file.ts', key, body: { message: 'steward', branch: 'pr-7', content: Buffer.from('export const answer = 42;\n').toString('base64') } });
const onLine = { replacement: 'const answer = 42;', position: { commit_id: HEAD, path: 'src/a.ts', line: 3 } };

// One claimed steward task of pull request 7, with the author's consent when `consent` is set and a suggestion otherwise.
async function engine(t, { consent = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'steward-engine-')), store = await openStore(':memory:', Buffer.alloc(32, 9));
  const manager = new LocalManager('101', root);
  t.after(async () => { await manager.recover(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const requests = [];
  const github = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const path = new URL(req.url, 'http://fixture').pathname;
    if (req.method !== 'GET') requests.push({ method: req.method, path, body: raw ? JSON.parse(raw) : null });
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (path === '/repositories/101') return send({ id: '101', owner: { id: '10' }, full_name: 'fixture/project-101', default_branch: 'main' });
    if (path === '/user') return send({ id: 900, login: 'fixture-bot' });
    if (req.method === 'GET' && path === '/repos/fixture/project-101/pulls/7') {
      return send({ number: 7, node_id: 'PR_7', html_url: 'https://github.com/fixture/project-101/pull/7', state: 'open',
        user: { id: 501, login: 'author', type: 'User' }, head: { sha: HEAD, ref: 'pr-7', repo: { id: '101' } }, base: { ref: 'main', repo: { id: '101' } } });
    }
    if (req.method === 'GET') return send({ message: 'Not Found' }, 404);
    send({ id: 31, html_url: 'https://github.com/fixture/project-101/pull/7#discussion_r31' }, 201);
  });
  github.listen(0, '127.0.0.1'); await once(github, 'listening');
  t.after(() => new Promise(resolve => { github.close(resolve); github.closeAllConnections(); }));
  const gh = 'http://127.0.0.1:' + github.address().port;

  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,?,'now')", store.secrets.seal({ token: 'fixture-bot-token' }, 'account:a'));
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/project-101','10','a')");
  await seed(store, "INSERT INTO policies(repository_id,enabled,capability_ceiling,auto_merge_policy,direct_branch_writes,steward_enabled) VALUES('101',1,'merge','allow_all',1,1)");
  if (consent) await saveStewardAuthorization(store.pg.sql, { github_user_id: '501', repository_id: '101', capabilities: ['ci_failure_watch'], updated_by: 'console-1' });
  const id = 'steward-task-1';
  // The task as the control plane's own trigger writes it, claimed by this engine as the scheduler claims a task.
  await insertTask(store, { id, repository_id: '101', kind: 'task.request', status: 'queued', summary: 'steward', input: { prompt: 'steward', object_type: 'pull_request', [STEWARD_TASK_MARKER]: { capability: 'ci_failure_watch' } }, object_number: 7 }, { steward: true });
  await seed(store, "UPDATE tasks SET status='running',claim_token='claim' WHERE id=?", id);
  await seed(store, "INSERT INTO task_claims VALUES(?,'101','claim','now')", id);
  const cancel = () => updateTasks(store, sql => sql`id = ${id}`, { status: 'cancelled' });
  const run = async action => {
    const remove = registerStewardAction('ci_failure_watch', action);
    t.after(remove);
    await new TaskEngine(store, manager, gh).run(id, 'claim');
  };
  const sent = () => requests.map(request => request.method + ' ' + request.path);
  const ledger = async () => (await store.pg.sql`SELECT result, reason FROM steward_actions ORDER BY id`).map(row => ({ ...row }));
  const task = async () => {
    const [row] = await store.pg.sql`SELECT status, error_code FROM tasks WHERE id = ${id}`;
    assert.equal(row.status, 'cancelled');
    assert.notEqual(row.error_code, 'steward_action_failed');
  };
  return { run, cancel, sent, ledger, task };
}

test('a steward task the engine runs writes nothing once it is cancelled: the engine\'s own guard stops the action between two pushes', { timeout: 60_000 }, async t => {
  const e = await engine(t);
  await e.run(async context => {
    await context.push(file('test:file-1'));
    // A person cancels the task while its action goes on. This is how the control plane records a cancel, and what it
    // writes is what tells a running task's guard that the task changed.
    await e.cancel();
    // The action makes nothing of the refusal, as an action that catches its errors would.
    await context.push(file('test:file-2')).then(() => null, () => null);
  });

  // The first push went out. The second was stopped before anything was reserved for it: nothing reached GitHub for it,
  // and the ledger says nothing about it.
  assert.deepEqual(e.sent(), ['PUT /repos/fixture/project-101/contents/src/new-file.ts']);
  assert.deepEqual(await e.ledger(), [{ result: 'pushed', reason: null }]);
  // The task ended as the cancelled task it is, not as a failed action of the steward.
  await e.task();
});

test('a steward task the engine runs ends as cancelled when its guard stops the suggestion comment before it goes out: no comment is sent and no row is written', { timeout: 60_000 }, async t => {
  // Without the author's consent the action gets a suggestion, not a push.
  const e = await engine(t, { consent: false });
  await e.run(async context => {
    await e.cancel();
    await context.suggest(onLine).then(() => null, () => null);
  });

  assert.deepEqual(e.sent(), []);
  assert.deepEqual(await e.ledger(), []);
  await e.task();
});

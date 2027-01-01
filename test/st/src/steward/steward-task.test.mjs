import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { Redactor, TaskError } from '../../../../dist/agent/common.js';
import { GitHub } from '../../../../dist/github/client.js';
import { pauseStewardPullRequest, saveStewardAuthorization, StewardWriteRefused } from '../../../../dist/steward/authorizations.js';
import { readStewardBudgets, STEWARD_BUDGETS } from '../../../../dist/steward/limits.js';
import { registerStewardAction, runStewardTask, stewardTaskSettlement, stewardWriteAllowed } from '../../../../dist/steward/execution.js';
import { readStewardTask, STEWARD_TASK_MARKER } from '../../../../dist/steward/task-marker.js';
import { insertTask } from '../../../../dist/tasks/repo/tasks.js';

// #47: the task entry of the steward. A task request is a steward task only by the marker the control plane itself puts
// in its input, and the marker grants nothing: what the task does is decided by the steward's ledger before anything
// begins, and the one way it changes a pull request's branch is `pushWithStewardConsent`.

const HEAD = 'a'.repeat(40);
const MARKER = { capability: 'ci_failure_watch' };

// A repository with the steward switched on, and a GitHub that names the author of pull request 7 (the same repository)
// and of pull request 8 (a fork), and answers a write of a file.
async function fixture(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 9)); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,?, 'now')", store.secrets.seal({ token: 'fixture-bot-token' }, 'account:a'));
  await seed(store, "INSERT INTO repositories VALUES('r','fixture/r','10','a')");
  await seed(store, "INSERT INTO policies(repository_id,enabled,capability_ceiling,auto_merge_policy,direct_branch_writes,steward_enabled) VALUES('r',1,'merge','allow_all',1,1)");
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const path = new URL(req.url, 'http://fixture').pathname;
    if (req.method !== 'GET') requests.push({ method: req.method, path, body: raw ? JSON.parse(raw) : null });
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (path === '/repositories/r') return send({ id: 'r', owner: { id: '10' }, full_name: 'fixture/r', default_branch: 'main' });
    if (path === '/user') return send({ id: 900, login: 'fixture-bot' });
    let match;
    if (req.method === 'GET' && (match = /^\/repos\/fixture\/r\/issues\/(\d+)$/.exec(path))) return send({ number: Number(match[1]), pull_request: {} });
    if (req.method === 'GET' && (match = /^\/repos\/fixture\/r\/pulls\/(\d+)$/.exec(path))) {
      const number = Number(match[1]);
    // Pull request 8 has its head in another repository. 9 is opened inside a repository that is itself a fork, from a
    // branch whose name has a slash. 10 has its head in another repository that GitHub does not call a fork. 11 has a
    // head branch whose name keeps a percent escape.
    const headRepo = number === 8 ? { id: 'fork', fork: true } : number === 9 ? { id: 'r', fork: true } : number === 10 ? { id: 'other' } : { id: 'r' };
      return send({ number, node_id: 'PR_' + number, html_url: 'https://github.com/fixture/r/pull/' + number, state: 'open',
        user: { id: 501, login: 'author', type: 'User' }, head: { sha: HEAD, ref: number === 11 ? 'mai%6E' : number === 9 ? 'feature/pr-9' : 'pr-' + number, repo: headRepo }, base: { ref: 'main', repo: { id: 'r' } } });
    }
    if (req.method === 'GET') return send({ message: 'Not Found' }, 404);
    send({ id: 31, html_url: 'https://github.com/fixture/r/pull/7#discussion_r31' }, 201);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const apiUrl = 'http://127.0.0.1:' + server.address().port;
  const repository = { ...(await store.pg.sql`SELECT * FROM repositories WHERE id='r'`)[0] };
  const connect = async () => { const github = new GitHub(store, repository, new Redactor(), async () => {}, apiUrl); await github.connect(false, undefined, { pull_requests: 'read' }, false); return github; };
  const consent = () => saveStewardAuthorization(store.pg.sql, { github_user_id: '501', repository_id: 'r', capabilities: ['ci_failure_watch'], updated_by: 'console-1' });
  const input = (extra = {}) => ({ prompt: 'steward', object_type: 'pull_request', ...extra });
  // A task request as the control plane's own trigger writes it, and as anyone else does.
  // `inputOverride` replaces keys of the input, the marker included; `more` replaces other columns of the task.
  const own = (id, inputOverride = {}, more = {}) => insertTask(store, { id, repository_id: 'r', kind: 'task.request', status: 'queued', summary: 'steward', input: input({ [STEWARD_TASK_MARKER]: MARKER, ...inputOverride }), object_number: 7, ...more }, { steward: true });
  const task = async id => ({ ...(await store.pg.sql`SELECT * FROM tasks WHERE id=${id}`)[0] });
  // A write of a file of the head branch of pull request 7.
  const FILE = { method: 'PUT', path: '/contents/src/new-file.ts', body: { message: 'steward', branch: 'pr-7', content: Buffer.from('export const answer = 42;\n').toString('base64') }, key: 'test:file' };
  const onLine = { replacement: 'const answer = 42;', position: { commit_id: HEAD, path: 'src/a.ts', line: 3 } };
  const ledger = async () => (await store.pg.sql`SELECT pr_number, result, reason FROM steward_actions ORDER BY id`).map(row => ({ ...row }));
  const writes = async () => (await store.pg.sql`SELECT actor, method, path FROM github_writes ORDER BY seq`).map(row => ({ ...row }));
  // Registers an action that records how it was called and does what `do` says.
  const action = (do_ = () => {}) => {
    const calls = [];
    const remove = registerStewardAction('ci_failure_watch', async context => { calls.push({ mode: context.mode, request: context.request }); await do_(context); });
    t.after(remove);
    return calls;
  };
  const run = (task, client, options = {}) => runStewardTask(store, task, repository, client, { apiUrl, ...options });
  return { store, requests, repository, connect, consent, input, own, task, FILE, onLine, ledger, writes, action, run };
}

test('with the consent in place a steward task changes the branch only through pushWithStewardConsent, as the steward, and both ledgers say so', async t => {
  const f = await fixture(t);
  await f.consent();
  const pushes = [];
  const calls = f.action(async context => { pushes.push(await context.push(f.FILE)); });
  assert.equal(await f.own('t1'), true);
  const github = await f.connect();

  assert.deepEqual(await f.run(await f.task('t1'), github), { outcome: 'done', mode: 'push' });

  // The action ran once, in push mode, for the pull request's author as GitHub names them.
  assert.deepEqual(calls.map(call => [call.mode, call.request.github_user_id, call.request.fork, call.request.pr_number]), [['push', '501', false, 7]]);
  assert.deepEqual(pushes.map(push => push.pushed), [true]);
  // One write of a file reached GitHub, and nothing else.
  assert.deepEqual(f.requests.map(sent => [sent.method, sent.path]), [['PUT', '/repos/fixture/r/contents/src/new-file.ts']]);
  // It is in the GitHub write ledger under the steward's name, and the steward's ledger counts it as a push.
  assert.deepEqual((await f.writes()).map(write => [JSON.parse(write.actor).kind, write.method, write.path]), [['steward', 'PUT', '/contents/src/new-file.ts']]);
  assert.deepEqual((await f.ledger()).map(row => [row.pr_number, row.result]), [[7, 'pushed']]);
});

test('the marker grants nothing by itself: without the author\'s consent nothing is written to the branch, whatever the action asks for', async t => {
  const f = await fixture(t);
  const outcomes = [];
  f.action(async context => { outcomes.push([context.mode, (await context.push(f.FILE)).pushed]); });
  assert.equal(await f.own('t1'), true);
  const github = await f.connect();

  // The ledger allows a suggestion, not a push: the action hears that, and its push sends nothing.
  assert.deepEqual(await f.run(await f.task('t1'), github), { outcome: 'done', mode: 'suggestion' });
  assert.deepEqual(outcomes, [['suggestion', false]]);
  assert.equal(f.requests.length, 0);
  assert.equal((await f.writes()).length, 0);
  assert.equal((await f.ledger()).some(row => row.result === 'pushed'), false);
});

test('a pull request the ledger allows nothing for ends the task before any action: nothing is called and nothing reaches GitHub', async t => {
  const f = await fixture(t);
  await f.consent();
  const calls = f.action();
  assert.equal(await f.own('t1'), true);
  await pauseStewardPullRequest(f.store.pg.sql, { repository_id: 'r', pr_number: 7, paused_by: 'console-1' });
  const github = await f.connect();

  const result = await f.run(await f.task('t1'), github);
  assert.equal(result.outcome, 'denied');
  assert.deepEqual([result.decision.mode, result.decision.refusal], ['none', 'paused']);
  assert.equal(calls.length, 0);
  assert.equal(f.requests.length, 0);
  assert.equal((await f.writes()).length, 0);
});

test('a pull request from a fork gets the action in suggestion mode: one comment goes out, and a push from the action sends nothing', async t => {
  const f = await fixture(t);
  await f.consent();
  const outcomes = [];
  f.action(async context => {
    outcomes.push(await context.suggest(f.onLine));
    // The action asks for a push all the same: the ledger allowed a suggestion, so nothing is written to the branch.
    outcomes.push((await context.push(f.FILE)).pushed);
  });
  assert.equal(await f.own('t1', {}, { object_number: 8 }), true);
  const github = await f.connect();

  assert.deepEqual(await f.run(await f.task('t1'), github), { outcome: 'done', mode: 'suggestion' });
  assert.deepEqual(outcomes, [{ sent: true }, false]);
  assert.deepEqual(f.requests.map(sent => [sent.method, sent.path]), [['POST', '/repos/fixture/r/pulls/8/comments']]);
  // The ledger keeps the comment, and the push the action asked for as what it was: refused by the decision.
  assert.deepEqual((await f.ledger()).map(row => [row.pr_number, row.result]), [[8, 'suggested'], [8, 'denied']]);
});

test('an action that raises ends the task as failed, and what it wrote before raising stays in the ledger', async t => {
  const f = await fixture(t);
  await f.consent();
  f.action(async context => { await context.push(f.FILE); throw new Error('the action gave up'); });
  assert.equal(await f.own('t1'), true);
  const github = await f.connect();

  assert.deepEqual(await f.run(await f.task('t1'), github), { outcome: 'failed', error: 'the action gave up' });
  assert.deepEqual((await f.ledger()).map(row => row.result), ['pushed']);
});

test('a capability nothing is registered for does nothing, and neither does a pull request GitHub does not answer for', async t => {
  const f = await fixture(t);
  await f.consent();
  assert.equal(await f.own('t1'), true);
  let github = await f.connect();
  // Nothing is registered for the capability in this test: the task ends without an action and without a request.
  assert.deepEqual(await f.run(await f.task('t1'), github), { outcome: 'no_action' });
  assert.equal(f.requests.length, 0);
  assert.equal((await f.ledger()).length, 0);

  // GitHub answers nothing for a pull request (here: it cannot be reached): no request is made, so nothing is refused or counted.
  const calls = f.action();
  assert.deepEqual(await f.run(await f.task('t1'), { request: async () => { throw new Error('offline'); }, path: value => value }), { outcome: 'no_pull_request' });
  assert.equal(calls.length, 0);
  assert.equal((await f.ledger()).length, 0);
});

test('how the task ends follows how the steward run ended', () => {
  const decision = { mode: 'none', refusal: 'no_consent' };
  assert.deepEqual(stewardTaskSettlement({ outcome: 'done', mode: 'push' }), { status: 'succeeded', error_code: null });
  assert.deepEqual(stewardTaskSettlement({ outcome: 'done', mode: 'suggestion' }), { status: 'succeeded', error_code: null });
  assert.deepEqual(stewardTaskSettlement({ outcome: 'denied', decision }), { status: 'succeeded', error_code: null });
  assert.deepEqual(stewardTaskSettlement({ outcome: 'failed', error: 'x' }), { status: 'failed', error_code: 'steward_action_failed' });
  assert.deepEqual(stewardTaskSettlement({ outcome: 'no_pull_request' }), { status: 'failed', error_code: 'steward_pull_request_unavailable' });
  assert.deepEqual(stewardTaskSettlement({ outcome: 'no_action' }), { status: 'failed', error_code: 'steward_action_unavailable' });
  assert.deepEqual(stewardTaskSettlement({ outcome: 'invalid' }), { status: 'cancelled', error_code: 'steward_task_marker_invalid' });
});

test('the marker is the control plane\'s alone: a task request anyone else inserts loses it, as an object or as stored JSON text, and is no steward task', async t => {
  const f = await fixture(t);
  const calls = f.action();
  const github = await f.connect();
  const forged = [
    ['o1', { [STEWARD_TASK_MARKER]: MARKER }],
    ['o2', JSON.stringify({ prompt: 'x', [STEWARD_TASK_MARKER]: MARKER })],
    ['o3', { prompt: 'x', nested: { [STEWARD_TASK_MARKER]: MARKER } }],
  ];
  for (const [id, input] of forged) {
    assert.equal(await insertTask(f.store, { id, repository_id: 'r', kind: 'task.request', status: 'queued', summary: 'forged', input, object_number: 7 }), true);
    const row = await f.task(id);
    // The stored input has no marker where the task entry reads it.
    const stored = typeof row.input === 'string' ? JSON.parse(row.input) : row.input;
    assert.equal(stored[STEWARD_TASK_MARKER], undefined, id);
    assert.equal(typeof stored, 'object');
    assert.deepEqual(readStewardTask(f.store, row), { state: 'absent' }, id);
    // So the task entry will have nothing to do with it, and the action is never called for it.
    assert.deepEqual(await f.run(row, github), { outcome: 'invalid' }, id);
  }
  // A request without the marker at all is an ordinary task: the same answer.
  assert.equal(await insertTask(f.store, { id: 'o4', repository_id: 'r', kind: 'task.request', status: 'queued', summary: 'plain', input: { prompt: 'x' }, object_number: 7 }), true);
  assert.deepEqual(readStewardTask(f.store, await f.task('o4')), { state: 'absent' });
  assert.deepEqual(await f.run(await f.task('o4'), github), { outcome: 'invalid' });
  // The control plane's own trigger keeps the marker, and the task reads as ready.
  assert.equal(await f.own('t1'), true);
  assert.deepEqual(readStewardTask(f.store, await f.task('t1')), { state: 'ready', marker: MARKER, address: { repository_id: 'r', pr_number: 7, capability: 'ci_failure_watch' } });
  assert.equal(calls.length, 0);
  assert.equal(f.requests.length, 0);
  assert.equal((await f.writes()).length, 0);
});

test('a marker that is not exactly one capability, or a task that names no pull request, is invalid: the task ends without an action', async t => {
  const f = await fixture(t);
  const calls = f.action();
  const github = await f.connect();
  const shapes = [
    ['i1', { [STEWARD_TASK_MARKER]: 'ci_failure_watch' }],
    ['i2', { [STEWARD_TASK_MARKER]: { capability: 'approve' } }],
    ['i3', { [STEWARD_TASK_MARKER]: { ...MARKER, extra: 1 } }],
    ['i4', { [STEWARD_TASK_MARKER]: [MARKER] }],
    ['i5', { [STEWARD_TASK_MARKER]: null }],
    ['i6', { [STEWARD_TASK_MARKER]: { capability: 'ci_failure_watch' } }],
  ];
  for (const [id, input] of shapes) {
    // The control plane's own insertion is what stores these: the reading, not the insertion, is what is tested here.
    assert.equal(await f.own(id, input, id === 'i6' ? { object_number: null } : {}), true);
    const row = await f.task(id);
    assert.deepEqual(readStewardTask(f.store, row), { state: 'invalid' }, id);
    assert.deepEqual(await f.run(row, github), { outcome: 'invalid' }, id);
  }
  assert.equal(calls.length, 0);
  assert.equal(f.requests.length, 0);
  assert.equal((await f.writes()).length, 0);
  assert.equal((await f.ledger()).length, 0);
});

test('the route agents and tools use to create a task cannot make a steward task: the marker is an unknown field, and a request without it is an ordinary task', async t => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '301');
  const body = { repository_id: '301', request: 'look at PR #7', contract: { goal: 'look at PR #7', scope: ['PR #7'], criteria: ['a report'], endpoint: 'report' }, intent: 'report' };

  const refused = await admin('/api/tasks', 'POST', { ...body, [STEWARD_TASK_MARKER]: MARKER });
  // The management API's own field check answers first, before the route's.
  assert.deepEqual([refused.status, refused.value.error], [400, 'unexpected_management_field']);
  assert.equal((await h.store.pg.sql`SELECT id FROM tasks WHERE repository_id='301'`).length, 0);

  // The same request without the marker is an ordinary task request, and its stored input has no marker.
  const created = await admin('/api/tasks', 'POST', body);
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const row = { kind: 'task.request', ...(await h.store.pg.sql`SELECT * FROM tasks WHERE id=${created.value.id}`)[0] };
  assert.equal(readStewardTask(h.store, row).state, 'absent');
});

// #585 review: what a steward action may write, and how a refused or a replayed write is settled. Each test runs one
// action that asks for its writes in turn on one pull request.

const CONTENT = Buffer.from('export const answer = 42;\n').toString('base64');
// A write of a file, of the head branch unless `fields` names another one or none.
const file = (key, fields = {}) => ({ method: 'PUT', path: '/contents/src/new-file.ts', key, body: { message: 'steward', branch: 'pr-7', content: CONTENT, ...fields } });
// An update of the ref of a branch.
const ref = (path, key, fields = {}) => ({ method: 'PATCH', path, key, body: { sha: HEAD, ...fields } });

// What each push came back with: the code of its refusal, `sent` when it was made, or `not pushed` when the ledger
// allowed no push. A push refused by the ledger is not an error.
const outcome = answer => answer.error instanceof StewardWriteRefused ? answer.error.code
  : answer.error ? 'raised: ' + String(answer.error.message ?? answer.error) : answer.value.pushed === false ? 'not pushed' : 'sent';

async function asking(t, writes, { number = 7, policy } = {}) {
  const f = await fixture(t);
  if (policy) await seed(f.store, `UPDATE policies SET ${policy} WHERE repository_id = 'r'`);
  await f.consent();
  const answers = [];
  const calls = f.action(async context => {
    for (const write of writes) answers.push(await context.push(write).then(value => ({ value }), error => ({ error })));
  });
  await f.own('t1', {}, { object_number: number });
  const run = await f.run(await f.task('t1'), await f.connect());
  const sent = () => f.requests.map(request => request.method + ' ' + request.path);
  const outcomes = () => answers.map(outcome);
  const ledger = async () => (await f.store.pg.sql`SELECT result, reason, write_refusal_code, write_replayed FROM steward_actions ORDER BY id`).map(row => ({ ...row }));
  const budgets = async () => {
    const read = await readStewardBudgets(f.store.pg.sql, { repository_id: 'r', pr_number: number });
    return [read.repository_pushes.used, read.pull_request_actions.used, read.consecutive_failures.used];
  };
  return { ...f, answers, calls, run, sent, outcomes, ledger, budgets };
}

test('a refusal the write exit returns as a value is never taken for a push that went out: the row keeps its code, no budget counts it, and it is one failure', async t => {
  // The project's ceiling is below the tier of a push. The ledger does not read the ceiling; the write exit refuses the
  // write with a value, as it answers most refusals.
  const f = await asking(t, [file('test:file')], { policy: "capability_ceiling = 'develop'" });
  assert.equal(f.calls[0].mode, 'push');
  assert.ok(f.answers[0].error instanceof StewardWriteRefused, String(f.answers[0].error ?? f.answers[0].value));
  assert.equal(f.answers[0].error.code, 'capability_ceiling');
  assert.deepEqual(f.sent(), []);
  assert.deepEqual(await f.ledger(), [{ result: 'unknown', reason: 'write_error', write_refusal_code: 'capability_ceiling', write_replayed: false }]);
  // The repository's hour and the pull request's day count nothing; the failure counts.
  assert.deepEqual(await f.budgets(), [0, 0, 1]);
});

test('the steward writes the head branch only: a file of another branch and the ref of another branch are refused before anything is sent', async t => {
  const f = await asking(t, [file('test:file-main', { branch: 'main' }), file('test:file'), ref('/git/refs/heads/main', 'test:ref-main')]);
  assert.deepEqual(f.outcomes(), ['steward_write_not_allowed', 'sent', 'steward_write_not_allowed']);
  assert.deepEqual(f.sent(), ['PUT /repos/fixture/r/contents/src/new-file.ts']);
  // A refused write costs the day nothing and counts as one failure; the push that went out ends the run of failures.
  assert.deepEqual((await f.ledger()).map(row => [row.result, row.reason, row.write_refusal_code]),
    [['unknown', 'write_error', 'steward_write_not_allowed'], ['pushed', null, null], ['unknown', 'write_error', 'steward_write_not_allowed']]);
  assert.deepEqual(await f.budgets(), [1, 1, 1]);
});

test('a branch name is compared whole: a name that only begins alike is another branch, and so is a file write that names no branch', async t => {
  // A file write that names no branch goes to the repository's default branch.
  const f = await asking(t, [file('test:file-alike', { branch: 'pr-7x' }), file('test:file-1'), file('test:file-none', { branch: undefined }), file('test:file-2'), ref('/git/refs/heads/pr-7x', 'test:ref-alike')]);
  assert.deepEqual(f.outcomes(), ['steward_write_not_allowed', 'sent', 'steward_write_not_allowed', 'sent', 'steward_write_not_allowed']);
  assert.deepEqual(f.sent(), ['PUT /repos/fixture/r/contents/src/new-file.ts', 'PUT /repos/fixture/r/contents/src/new-file.ts']);
});

test('nothing else is written: creating a ref, deleting the ref of the head branch and creating a tag are refused', async t => {
  const f = await asking(t, [
    { method: 'POST', path: '/git/refs', key: 'test:new-ref', body: { ref: 'refs/heads/pr-7-copy', sha: HEAD } },
    file('test:file-1'),
    { method: 'DELETE', path: '/git/refs/heads/pr-7', key: 'test:delete-ref', body: {} },
    file('test:file-2'),
    { method: 'POST', path: '/git/tags', key: 'test:tag', body: { tag: 'v9', sha: HEAD } },
  ]);
  assert.deepEqual(f.outcomes(), ['steward_write_not_allowed', 'sent', 'steward_write_not_allowed', 'sent', 'steward_write_not_allowed']);
  assert.deepEqual(f.sent(), ['PUT /repos/fixture/r/contents/src/new-file.ts', 'PUT /repos/fixture/r/contents/src/new-file.ts']);
});

test('the head branch is never force-updated: `force` must be absent, null or false', async t => {
  const f = await asking(t, [ref('/git/refs/heads/pr-7', 'test:ref-forced', { force: true }), ref('/git/refs/heads/pr-7', 'test:ref-plain'),
    ref('/git/refs/heads/pr-7', 'test:ref-unforced', { force: false }), file('test:file-forced', { force: true })]);
  assert.deepEqual(f.outcomes(), ['steward_write_not_allowed', 'sent', 'sent', 'steward_write_not_allowed']);
  assert.deepEqual(f.sent(), ['PATCH /repos/fixture/r/git/refs/heads/pr-7', 'PATCH /repos/fixture/r/git/refs/heads/pr-7']);
});

test('a route that merges the pull request is refused, whatever resource the write exit files it under', async t => {
  const f = await asking(t, [
    { method: 'PUT', path: '/pulls/7/merge', key: 'test:merge', body: {} },
    { method: 'POST', path: '/merges', key: 'test:merge-2', body: { base: 'main', head: 'pr-7' } },
  ]);
  assert.deepEqual(f.outcomes(), ['steward_write_not_allowed', 'steward_write_not_allowed']);
  assert.deepEqual(f.sent(), []);
  assert.deepEqual((await f.ledger()).map(row => row.write_refusal_code), ['steward_write_not_allowed', 'steward_write_not_allowed']);
});

test('a Git object may be created, and a head branch whose name has a slash is matched whole', async t => {
  // The head branch of pull request 9 is `feature/pr-9`.
  const f = await asking(t, [
    ref('/git/refs/heads/feature/pr-9/extra', 'test:ref-longer'),
    { method: 'POST', path: '/git/blobs', key: 'test:blob', body: { content: Buffer.from('answer').toString('base64'), encoding: 'base64' } },
    ref('/git/refs/heads/feature/pr-9', 'test:ref-head'),
    file('test:file-9', { branch: 'feature/pr-9' }),
  ], { number: 9 });
  assert.deepEqual(f.outcomes(), ['steward_write_not_allowed', 'sent', 'sent', 'sent']);
  assert.deepEqual(f.sent(), ['POST /repos/fixture/r/git/blobs', 'PATCH /repos/fixture/r/git/refs/heads/feature/pr-9', 'PUT /repos/fixture/r/contents/src/new-file.ts']);
});

test('a push the write exit answers with the result of an earlier one is a replayed write: it reaches GitHub once and costs the day nothing', async t => {
  const f = await asking(t, [file('test:file'), file('test:file')]);
  assert.deepEqual(f.outcomes(), ['sent', 'sent']);
  assert.equal(f.answers[1].value.value.replayed, true);
  assert.deepEqual(f.sent(), ['PUT /repos/fixture/r/contents/src/new-file.ts']);
  assert.deepEqual((await f.ledger()).map(row => [row.result, row.write_replayed]), [['pushed', false], ['pushed', true]]);
  // The repository's hour counts both pushes; the pull request's day counts the one that reached GitHub.
  assert.deepEqual(await f.budgets(), [2, 1, 0]);
});

test('a pull request opened inside a repository that is itself a fork is not from a fork: with the author\'s consent the action may push', async t => {
  // GitHub says of the repository of pull request 9 that it is a fork. Its head and its base are that repository.
  const f = await asking(t, [file('test:file-9', { branch: 'feature/pr-9' })], { number: 9 });
  assert.equal(f.calls[0].mode, 'push');
  assert.equal(f.calls[0].request.fork, false);
  assert.deepEqual(f.outcomes(), ['sent']);
});

test('a pull request whose head is another repository than its base is from a fork, whether or not GitHub calls that repository a fork', async t => {
  const f = await asking(t, [file('test:file-10', { branch: 'pr-10' })], { number: 10 });
  assert.equal(f.calls[0].mode, 'suggestion');
  assert.equal(f.calls[0].request.fork, true);
  // The action asked for a push all the same: the ledger allowed a suggestion, so nothing is written to the branch.
  assert.deepEqual(f.outcomes(), ['not pushed']);
  assert.deepEqual(f.sent(), []);
});

test('the task\'s own guard is asked before anything is reserved for a push: once it refuses, no write goes out, no row is written, no budget is used, and its error ends the task', async t => {
  const f = await fixture(t);
  await f.consent();
  // What the engine's guard raises when it finds the task cancelled (src/agent/engine.ts, `check`).
  const stopped = new TaskError('task_claim_revoked', 'cancelled', 'The task was cancelled.');
  let cancelled = false;
  const guard = async () => { if (cancelled) throw stopped; };
  f.action(async context => {
    await context.push(file('test:file-1'));
    cancelled = true;
    // The action makes nothing of the refusal, as an action that catches its errors would.
    await context.push(file('test:file-2')).then(() => null, () => null);
  });
  await f.own('t1');
  // The guard's error is the task's own end. It is not turned into a failed action of the steward, whatever the action
  // made of it.
  await assert.rejects(f.run(await f.task('t1'), await f.connect(), { guard }), error => error === stopped);
  assert.deepEqual(f.requests.map(request => request.method + ' ' + request.path), ['PUT /repos/fixture/r/contents/src/new-file.ts']);
  assert.deepEqual((await f.store.pg.sql`SELECT result, reason FROM steward_actions ORDER BY id`).map(row => ({ ...row })), [{ result: 'pushed', reason: null }]);
  // The hour and the day count the one push that went out; the run of failures counts nothing.
  const budgets = await readStewardBudgets(f.store.pg.sql, { repository_id: 'r', pr_number: 7 });
  assert.deepEqual([budgets.repository_pushes.used, budgets.pull_request_actions.used, budgets.consecutive_failures.used], [1, 1, 0]);
});

test('the author is told of a pause through the GitHub address the control plane is configured with, once', async t => {
  // Three pushes the write exit refuses with a value: the third completes the run of failures, and the pause is told to the
  // author on the way every other steward write goes.
  const f = await asking(t, [file('test:file-1'), file('test:file-2'), file('test:file-3')], { policy: "capability_ceiling = 'develop'" });
  assert.deepEqual(f.outcomes(), ['capability_ceiling', 'capability_ceiling', 'capability_ceiling']);
  const notices = f.requests.filter(request => request.method === 'POST');
  assert.deepEqual(notices.map(request => request.path), ['/repos/fixture/r/issues/7/comments']);
  assert.match(String(notices[0].body.body), /3/);
});

test('the path is read the way GitHub reads it: a head branch named `mai%6E` is not the ref path that names `main`, and a file write names the branch as GitHub does', async t => {
  // The head branch of pull request 11 is `mai%6E`. GitHub decodes `/git/refs/heads/mai%6E` to `main`, another branch.
  // `/git/refs/heads/mai%256E` is that branch's own path, but it keeps an escape once decoded, so it is refused too: the
  // safe side. The branch of a file write travels in the body of the request, as a name and not as a path, so it is
  // compared as the name it is. Each refusal is a failure of the run, so a push that goes out is placed between them:
  // the third failure in a row would pause the pull request.
  const f = await asking(t, [
    ref('/git/refs/heads/mai%6E', 'test:ref-decodes-to-main'),
    file('test:file-11', { branch: 'mai%6E' }),
    ref('/git/refs/heads/mai%256E', 'test:ref-keeps-an-escape'),
    file('test:file-11-again', { branch: 'mai%6E' }),
    file('test:file-of-main', { branch: 'main' }),
  ], { number: 11 });
  assert.deepEqual(f.outcomes(), ['steward_write_not_allowed', 'sent', 'steward_write_not_allowed', 'sent', 'steward_write_not_allowed']);
  assert.deepEqual(f.sent(), ['PUT /repos/fixture/r/contents/src/new-file.ts', 'PUT /repos/fixture/r/contents/src/new-file.ts']);
  assert.deepEqual(f.requests.map(request => request.body.branch), ['mai%6E', 'mai%6E']);
  assert.equal(f.requests.some(request => request.path.includes('/git/refs/heads/')), false);
});

test('a path that does not decode is no write of the head branch', () => {
  assert.equal(stewardWriteAllowed(ref('/git/refs/heads/100%', 'test:ref-undecodable'), '100%'), false);
});

// The task's guard inside the write paths. The write exit asks the guard itself right before it sends, so a task cancelled
// after the ledger reserved a push, or while a suggestion comment was about to go out, is stopped there and not only before.

test('a push the task\'s guard stops after the ledger reserved it is on record as stopped: the hour and the day count it, three in a row pause nothing and tell nobody, and the guard\'s error ends the task', async t => {
  const f = await fixture(t);
  await f.consent();
  // What the engine's guard raises when it finds the task cancelled (src/agent/engine.ts, `check`).
  const stopped = new TaskError('task_claim_revoked', 'cancelled', 'The task was cancelled.');
  // The guard finds nothing wrong while nothing is reserved for this pull request. Once the ledger holds a push of it on
  // its way, the task is cancelled as far as the guard is concerned, and stays so: that is the moment between the
  // reservation and the write exit asking the guard right before it sends.
  const guard = async () => {
    const [row] = await f.store.pg.sql`SELECT id FROM steward_actions WHERE pr_number = 7 AND result = 'unknown' AND reason = 'push_in_flight' LIMIT 1`;
    if (row) throw stopped;
  };
  f.action(async context => {
    // The action makes nothing of each refusal, as an action that catches its errors would, and asks three times.
    for (const key of ['test:file-1', 'test:file-2', 'test:file-3']) await context.push(file(key)).then(() => null, () => null);
  });
  await f.own('t1');
  // The guard's error is the task's own end, unchanged: the task is cancelled, not a failed action of the steward.
  await assert.rejects(f.run(await f.task('t1'), await f.connect(), { guard }), error => error === stopped);
  // Nothing reached GitHub: the write exit asks the guard before it sends.
  assert.deepEqual(f.requests, []);
  assert.deepEqual((await f.store.pg.sql`SELECT result, reason, write_kind, write_refusal_code FROM steward_actions ORDER BY id`).map(row => ({ ...row })),
    [1, 2, 3].map(() => ({ result: 'stopped', reason: null, write_kind: 'push', write_refusal_code: null })));
  // The hour and the day count the three writes, since each may have left before the guard stopped it. The run of failures
  // counts none of them, so the pull request is not paused and its author was told nothing.
  const budgets = await readStewardBudgets(f.store.pg.sql, { repository_id: 'r', pr_number: 7 });
  assert.deepEqual([budgets.repository_pushes.used, budgets.pull_request_actions.used, budgets.consecutive_failures.used], [3, 3, 0]);
  assert.deepEqual((await f.store.pg.sql`SELECT pr_number FROM steward_pr_pauses`).map(row => row.pr_number), []);
});

test('the task\'s guard is asked before the ledger says anything about a suggestion comment: once it refuses, no comment goes out, no row is written, and its error ends the task', async t => {
  const f = await fixture(t);
  // Without the author's consent the action gets a suggestion, not a push.
  const stopped = new TaskError('task_claim_revoked', 'cancelled', 'The task was cancelled.');
  const guard = async () => { throw stopped; };
  f.action(async context => { await context.suggest(f.onLine).then(() => null, () => null); });
  await f.own('t1');
  await assert.rejects(f.run(await f.task('t1'), await f.connect(), { guard }), error => error === stopped);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(await f.ledger(), []);
});

test('a suggestion comment the task\'s guard stops inside the write exit is on record as stopped, not as a failed write: the day counts it, three in a row pause nothing and tell nobody', async t => {
  const f = await fixture(t);
  const stopped = new TaskError('task_claim_revoked', 'cancelled', 'The task was cancelled.');
  f.action(async context => {
    for (let n = 1; n <= 3; n++) await context.suggest({ ...f.onLine, replacement: `const answer = ${n};` }).then(() => null, () => null);
  });
  // Three tasks, each cancelled between the ledger's ask before its comment and the write exit's ask right before the
  // comment would go out: the guard finds nothing wrong at its first ask and finds the task cancelled from then on.
  for (const id of ['t1', 't2', 't3']) {
    let asks = 0;
    const guard = async () => { if (++asks > 1) throw stopped; };
    await f.own(id);
    await assert.rejects(f.run(await f.task(id), await f.connect(), { guard }), error => error === stopped);
  }
  assert.deepEqual(f.requests, []);
  assert.deepEqual((await f.store.pg.sql`SELECT result, reason, write_kind FROM steward_actions ORDER BY id`).map(row => ({ ...row })),
    [1, 2, 3].map(() => ({ result: 'stopped', reason: null, write_kind: 'comment' })));
  // The day counts the three comments, since each may have left; the hour counts pushes only. The run of failures counts
  // none of them, so the pull request is not paused and its author was told nothing.
  const budgets = await readStewardBudgets(f.store.pg.sql, { repository_id: 'r', pr_number: 7 });
  assert.deepEqual([budgets.repository_pushes.used, budgets.pull_request_actions.used, budgets.consecutive_failures.used], [0, 3, 0]);
  assert.deepEqual((await f.store.pg.sql`SELECT pr_number FROM steward_pr_pauses`).map(row => row.pr_number), []);
});

test('a request whose own assessment pauses the pull request ends the task with the guard\'s error when the guard stops the comment of the pause, not as a request that was refused', async t => {
  const f = await fixture(t);
  await f.consent();
  // Three actions failed in a row on this pull request, and nothing is paused yet: the request of this task is what trips the
  // breaker, so the one write this task may still make is the comment of the pause.
  await f.store.pg.sql`INSERT INTO steward_actions(repository_id,pr_number,kind,github_user_id,result) SELECT 'r',7,'ci_failure_watch','501','failed' FROM generate_series(1,${STEWARD_BUDGETS.consecutive_failures})`;
  const stopped = new TaskError('task_claim_revoked', 'cancelled', 'The task was cancelled.');
  const guard = async () => { throw stopped; };
  const calls = f.action();
  await f.own('t1');
  // The guard stops the comment inside the write exit. Nothing reached GitHub and the action never ran. The pause and the row
  // of the refused request are on record all the same, and the task ends with the guard's own error.
  await assert.rejects(f.run(await f.task('t1'), await f.connect(), { guard }), error => error === stopped);
  assert.deepEqual(calls, []);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(await f.ledger(), [...Array(STEWARD_BUDGETS.consecutive_failures).fill({ pr_number: 7, result: 'failed', reason: null }),
    { pr_number: 7, result: 'denied', reason: 'failure_breaker_tripped' }]);
  assert.deepEqual((await f.store.pg.sql`SELECT pr_number FROM steward_pr_pauses`).map(row => row.pr_number), [7]);
});

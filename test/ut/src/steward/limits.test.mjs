import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, pgStatements, seed } from '../../../fixtures/store.mjs';
import {
  assessStewardAction,
  pushWithStewardConsent,
  recordStewardAction,
  resumeStewardPullRequest,
  saveStewardAuthorization,
} from '../../../../dist/steward/authorizations.js';
import { readStewardBudgets, refusedByStewardBudgets, STEWARD_BUDGETS } from '../../../../dist/steward/limits.js';

// Where GitHub is for a request that pauses the pull request as it arrives or as its push is reserved: the comment that
// tells the author of the pause goes to an address that answers nothing, so these cases stay on what they are about.
const QUIET = { apiUrl: 'http://127.0.0.1:9' };

// #47: what the steward may do in an hour, in a day and after failures in a row. Every budget is counted from the ledger
// each time it is read, and a request that used one up gets nothing. Nothing here reaches GitHub.

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
// A refusal code of the write exit, as an example of one kept on an unknown row.
const CODE = 'github_rate_limited';
// The outcomes whose row describes a write, and so says which write it was.
const WRITES = ['suggested', 'unknown', 'pushed', 'failed'];

async function fixture(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 9)); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,?,'now')", store.secrets.seal({ token: 'fixture-bot-token' }, 'account:a'));
  await seed(store, "INSERT INTO repositories VALUES('r','fixture/r','10','a')");
  await seed(store, "INSERT INTO policies(repository_id,enabled,capability_ceiling,auto_merge_policy,direct_branch_writes,steward_enabled) VALUES('r',1,'merge','allow_all',1,1)");
  const request = (overrides = {}) => ({ repository_id: 'r', pr_number: 7, github_user_id: '501', capability: 'ci_failure_watch', fork: false, ...overrides });
  const consent = () => saveStewardAuthorization(store.pg.sql, { github_user_id: '501', repository_id: 'r', capabilities: ['ci_failure_watch'], updated_by: 'console-1' });
  // One row of the ledger, written `ago` milliseconds ago. A row that comes from a refusal names it, as the ledger requires,
  // and a row that describes a write says which write it was: a comment for a suggestion, a push for anything else, unless
  // the test says otherwise.
  const row = async (result, { reason = null, ago = 0, pr = 7, code = null, write = null, replayed = false } = {}) => {
    const write_kind = WRITES.includes(result) ? write ?? (result === 'suggested' ? 'comment' : 'push') : null;
    const id = await recordStewardAction(store.pg.sql, request({ pr_number: pr }), result, { refusal: reason, write_kind, write_replayed: replayed });
    const written = store.pg.sql`now() - make_interval(0, 0, 0, 0, 0, 0, ${ago / 1000})`;
    if (code) await store.pg.sql`UPDATE steward_actions SET created_at = ${written}, write_refusal_code = ${code} WHERE id = ${id}`;
    else await store.pg.sql`UPDATE steward_actions SET created_at = ${written} WHERE id = ${id}`;
  };
  const rows = (count, result, options) => Promise.all(Array.from({ length: count }, () => row(result, options)));
  const pullRequest = { repository_id: 'r', pr_number: 7 };
  const budgets = () => readStewardBudgets(store.pg.sql, pullRequest);
  const refused = (pushing = true) => refusedByStewardBudgets(store.pg.sql, pullRequest, { pushing });
  const ledger = async () => (await store.pg.sql`SELECT pr_number, result, reason, head_sha, scope_tags FROM steward_actions ORDER BY id`).map(item => ({ ...item }));
  const pauses = async () => (await store.pg.sql`SELECT pr_number, paused_by FROM steward_pr_pauses ORDER BY pr_number`).map(item => ({ ...item }));
  return { store, request, consent, row, rows, budgets, refused, ledger, pauses };
}

test('the budgets are the signed numbers, and an empty ledger uses none of them', async t => {
  const f = await fixture(t);
  assert.deepEqual(STEWARD_BUDGETS, { repository_pushes_per_hour: 10, pull_request_actions_per_day: 6, consecutive_failures: 3 });
  assert.deepEqual(await f.budgets(), {
    repository_pushes: { used: 0, limit: 10, exhausted: false },
    pull_request_actions: { used: 0, limit: 6, exhausted: false },
    consecutive_failures: { used: 0, limit: 3, exhausted: false },
  });
  assert.equal(await f.refused(), null);
});

test('a repository gets ten pushes in an hour: the tenth goes out and the eleventh waits', async t => {
  const f = await fixture(t);
  // The pushes are made on another pull request, so that only the hour of the repository is in play.
  await f.rows(9, 'pushed', { pr: 8 });
  assert.deepEqual((await f.budgets()).repository_pushes, { used: 9, limit: 10, exhausted: false });
  assert.equal(await f.refused(), null);
  // Ten pushes in the hour: the next one would be the eleventh.
  await f.row('pushed', { pr: 8 });
  assert.deepEqual((await f.budgets()).repository_pushes, { used: 10, limit: 10, exhausted: true });
  assert.equal(await f.refused(), 'hourly_push_budget_exhausted');
  // A suggestion is not a push, so the hour of the repository does not hold it back.
  assert.equal(await f.refused(false), null);
});

test('the hour is a moving window: a push stops counting an hour after it happened', async t => {
  const f = await fixture(t);
  await f.rows(10, 'pushed', { ago: 61 * MINUTE, pr: 8 });
  assert.equal((await f.budgets()).repository_pushes.used, 0);
  assert.equal(await f.refused(), null);
  await f.rows(10, 'pushed', { ago: 59 * MINUTE, pr: 8 });
  assert.equal(await f.refused(), 'hourly_push_budget_exhausted');
});

test('a push whose fate is unknown takes a place in the hour, as a push that went out does', async t => {
  const f = await fixture(t);
  await f.rows(9, 'pushed', { pr: 8 });
  await f.row('unknown', { reason: 'write_error', pr: 8 });
  assert.deepEqual((await f.budgets()).repository_pushes, { used: 10, limit: 10, exhausted: true });
  assert.equal(await f.refused(), 'hourly_push_budget_exhausted');
  // An hour later it is out of the hour, like any other push.
  await f.store.pg.sql`UPDATE steward_actions SET created_at = now() - interval '61 minutes' WHERE result = 'unknown'`;
  assert.equal(await f.refused(), null);
});

test('a push the write exit refused with its code takes no place in the hour: nothing was written', async t => {
  const f = await fixture(t);
  await f.rows(10, 'unknown', { reason: 'write_error', code: CODE, pr: 8 });
  assert.equal((await f.budgets()).repository_pushes.used, 0);
  assert.equal(await f.refused(), null);
});

test('a comment whose fate is unknown takes no place in the hour of pushes', async t => {
  const f = await fixture(t);
  await f.rows(10, 'unknown', { reason: 'write_error', write: 'comment', pr: 8 });
  assert.equal((await f.budgets()).repository_pushes.used, 0);
  assert.equal(await f.refused(), null);
});

test('only a push that went out counts as a push: a comment, a failed push, a refusal, a cancellation and an allowance do not', async t => {
  const f = await fixture(t);
  for (const [result, reason] of [['suggested', 'fork_pull_request'], ['failed', null], ['denied', 'paused'], ['allowed', null], ['cancelled', 'paused'], ['unknown', 'write_error']]) {
    await f.row(result, { reason, write: result === 'unknown' ? 'comment' : null });
  }
  assert.equal((await f.budgets()).repository_pushes.used, 0);
});

test('a pull request gets six actions in a day: a comment, a push and a failed push are actions', async t => {
  const f = await fixture(t);
  for (const [result, reason] of [['suggested', 'fork_pull_request'], ['pushed', null], ['failed', null], ['suggested', 'no_authorization'], ['pushed', null]]) {
    await f.row(result, { reason });
  }
  assert.deepEqual((await f.budgets()).pull_request_actions, { used: 5, limit: 6, exhausted: false });
  assert.equal(await f.refused(), null);
  await f.row('pushed');
  assert.equal(await f.refused(), 'daily_action_budget_exhausted');
  // A suggestion is an action too, so the day of the pull request holds it back as well.
  assert.equal(await f.refused(false), 'daily_action_budget_exhausted');
});

test('a refusal, a cancellation and an allowance are not actions, and neither is a refused write that kept its code', async t => {
  const f = await fixture(t);
  await f.rows(2, 'denied', { reason: 'paused' });
  await f.row('cancelled', { reason: 'paused' });
  await f.row('allowed');
  await f.row('unknown', { reason: 'write_error', code: CODE });
  assert.equal((await f.budgets()).pull_request_actions.used, 0);
});

test('a write the write exit answered from a write it had sent before is on record and uses up none of the day', async t => {
  const f = await fixture(t);
  await f.rows(6, 'suggested', { reason: 'fork_pull_request', replayed: true });
  // The rows are kept for the record, and each says that nothing new reached GitHub.
  assert.deepEqual((await f.store.pg.sql`SELECT write_replayed FROM steward_actions ORDER BY id`).map(row => ({ ...row })),
    Array.from({ length: 6 }, () => ({ write_replayed: true })));
  assert.equal((await f.budgets()).pull_request_actions.used, 0);
  assert.equal(await f.refused(false), null);
  // The day counts the actions that were not replays, and they alone use it up.
  await f.rows(6, 'suggested', { reason: 'fork_pull_request' });
  assert.equal((await f.budgets()).pull_request_actions.used, 6);
  assert.equal(await f.refused(false), 'daily_action_budget_exhausted');
});

test('only a row that says a write went out can be a replay', async t => {
  const f = await fixture(t);
  for (const [outcome, detail] of [['denied', { refusal: 'paused' }], ['unknown', { refusal: 'write_error', write_kind: 'comment' }], ['failed', { write_kind: 'push' }]]) {
    await assert.rejects(recordStewardAction(f.store.pg.sql, f.request(), outcome, { ...detail, write_replayed: true }), error => error.status === 400 && error.code === 'invalid_steward_outcome');
  }
  assert.equal((await f.ledger()).length, 0);
});

test('a write that may have reached GitHub is an action; the actions of another pull request are not', async t => {
  const f = await fixture(t);
  await f.row('unknown', { reason: 'write_error' });
  await f.rows(6, 'pushed', { pr: 8 });
  assert.equal((await f.budgets()).pull_request_actions.used, 1);
  assert.equal(await f.refused(false), null);
});

test('the day is a moving window: an action stops counting a day after it happened', async t => {
  const f = await fixture(t);
  await f.rows(6, 'suggested', { reason: 'fork_pull_request', ago: 25 * HOUR });
  assert.equal(await f.refused(false), null);
  await f.rows(6, 'suggested', { reason: 'fork_pull_request', ago: 23 * HOUR });
  assert.equal(await f.refused(false), 'daily_action_budget_exhausted');
});

test('three failed actions in a row pause the pull request, and a write of unknown fate is a failure too', async t => {
  const f = await fixture(t);
  await f.row('failed');
  // An action that went well ends the run of failures.
  await f.row('pushed');
  await f.row('failed');
  assert.deepEqual((await f.budgets()).consecutive_failures, { used: 1, limit: 3, exhausted: false });
  await f.row('unknown', { reason: 'write_error' });
  assert.equal(await f.refused(), null);
  await f.row('unknown', { reason: 'write_error', code: CODE });
  assert.equal(await f.refused(), 'failure_breaker_tripped');
  assert.equal(await f.refused(false), 'failure_breaker_tripped');
});

test('a refusal, a cancellation or an allowance between two failures does not end the run', async t => {
  const f = await fixture(t);
  await f.row('failed');
  await f.row('denied', { reason: 'paused' });
  await f.row('cancelled', { reason: 'paused' });
  await f.row('allowed');
  await f.row('failed');
  await f.row('denied', { reason: 'paused' });
  assert.deepEqual((await f.budgets()).consecutive_failures, { used: 2, limit: 3, exhausted: false });
});

test('the failures are counted after the last stop for that reason', async t => {
  const f = await fixture(t);
  await f.rows(3, 'failed');
  await f.row('denied', { reason: 'failure_breaker_tripped' });
  assert.equal(await f.refused(), null);
  await f.row('failed');
  assert.deepEqual((await f.budgets()).consecutive_failures, { used: 1, limit: 3, exhausted: false });
});

test('a pull request paused by its failures comes before its day, and its day before the hour of the repository', async t => {
  const f = await fixture(t);
  await f.rows(10, 'pushed', { pr: 8 });
  await f.rows(6, 'suggested', { reason: 'fork_pull_request' });
  assert.equal(await f.refused(), 'daily_action_budget_exhausted');
  await f.rows(3, 'failed');
  assert.equal(await f.refused(), 'failure_breaker_tripped');
});

test('a request that used up the day of its pull request gets nothing, and the ledger says which budget', async t => {
  const f = await fixture(t);
  await f.consent();
  await f.rows(6, 'suggested', { reason: 'fork_pull_request' });
  assert.deepEqual(await assessStewardAction(f.store, f.request()), { mode: 'none', refusal: 'daily_action_budget_exhausted', code: null });
  assert.deepEqual((await f.ledger()).slice(-1), [{ pr_number: 7, result: 'denied', reason: 'daily_action_budget_exhausted', head_sha: null, scope_tags: [] }]);
});

test('the hour of the repository holds back a push and leaves a suggestion alone', async t => {
  const f = await fixture(t);
  await f.consent();
  await f.rows(10, 'pushed', { pr: 8 });
  assert.deepEqual(await assessStewardAction(f.store, f.request()), { mode: 'none', refusal: 'hourly_push_budget_exhausted', code: null });
  assert.equal((await assessStewardAction(f.store, f.request({ fork: true }))).mode, 'suggestion');
});

test('a push is not made once the repository used up its hour, although the gates passed a moment earlier', async t => {
  const f = await fixture(t);
  await f.consent();
  let pushes = 0;
  const push = async () => { pushes++; return 'pushed'; };
  const change = { head_sha: 'a'.repeat(40), scope_tags: ['tests'] };
  assert.deepEqual(await pushWithStewardConsent(f.store, f.request(), push, change), { pushed: true, value: 'pushed' });
  // Nine more pushes of the repository in the same hour, on another pull request. With the one just made that is the hour's
  // ten: the next push is not made, although the gates passed a moment earlier.
  await f.rows(9, 'pushed', { pr: 8 });
  assert.deepEqual(await pushWithStewardConsent(f.store, f.request(), push, change), { pushed: false, decision: { mode: 'none', refusal: 'hourly_push_budget_exhausted', code: null } });
  assert.equal(pushes, 1);
  assert.deepEqual((await f.ledger()).filter(row => row.pr_number === 7), [
    { pr_number: 7, result: 'pushed', reason: null, head_sha: 'a'.repeat(40), scope_tags: ['tests'] },
    { pr_number: 7, result: 'denied', reason: 'hourly_push_budget_exhausted', head_sha: 'a'.repeat(40), scope_tags: ['tests'] },
  ]);
});

test('actions one after another never go past the day of their pull request, with no second read before a comment', async t => {
  const f = await fixture(t);
  await f.consent();
  const request = f.request({ fork: true });
  // Six rounds. Each one is assessed, leaves its comment and writes its row before the next one begins: a pull request has
  // one action at a time. That is why a comment is not checked again right before it goes out.
  for (let round = 0; round < 6; round++) {
    assert.equal((await assessStewardAction(f.store, request)).mode, 'suggestion');
    await recordStewardAction(f.store.pg.sql, request, 'suggested', { refusal: 'fork_pull_request', write_kind: 'comment' });
  }
  assert.deepEqual(await assessStewardAction(f.store, request), { mode: 'none', refusal: 'daily_action_budget_exhausted', code: null });
});

const stopped = { pr_number: 7, result: 'denied', reason: 'failure_breaker_tripped', head_sha: null, scope_tags: [] };
const paused = { pr_number: 7, result: 'denied', reason: 'paused', head_sha: null, scope_tags: [] };

test('three failures in a row pause the pull request until a person resumes it, and the count starts again then', async t => {
  const f = await fixture(t);
  await f.consent();
  await f.rows(3, 'failed');
  assert.deepEqual(await assessStewardAction(f.store, f.request(), QUIET), { mode: 'none', refusal: 'failure_breaker_tripped', code: null });
  assert.deepEqual((await f.ledger()).slice(-1), [stopped]);
  // The pull request is paused, by the steward's own limit. From now on the first gate refuses every request, and nothing
  // else is written: not a second stop, and no push.
  assert.deepEqual(await f.pauses(), [{ pr_number: 7, paused_by: 'steward:failure_breaker' }]);
  assert.deepEqual(await assessStewardAction(f.store, f.request()), { mode: 'none', refusal: 'paused', code: null });
  assert.deepEqual((await f.ledger()).slice(-1), [paused]);
  let pushes = 0;
  const push = async () => { pushes++; };
  assert.deepEqual(await pushWithStewardConsent(f.store, f.request(), push), { pushed: false, decision: { mode: 'none', refusal: 'paused', code: null } });
  assert.equal(pushes, 0);
  // Three failures, the stop, and one row for each of the two requests that were refused as paused.
  assert.equal((await f.ledger()).length, 6);
  // A person resumes the pull request. That is the reset: the failures from before the stop no longer count.
  assert.equal(await resumeStewardPullRequest(f.store.pg.sql, { repository_id: 'r', pr_number: 7 }), true);
  assert.deepEqual(await f.pauses(), []);
  await f.rows(2, 'failed');
  assert.equal((await assessStewardAction(f.store, f.request())).mode, 'push');
  await f.row('failed');
  assert.deepEqual(await assessStewardAction(f.store, f.request(), QUIET), { mode: 'none', refusal: 'failure_breaker_tripped', code: null });
  assert.deepEqual(await f.pauses(), [{ pr_number: 7, paused_by: 'steward:failure_breaker' }]);
});

test('a push that would follow three failures in a row is not made, and it pauses the pull request', async t => {
  const f = await fixture(t);
  await f.consent();
  await f.rows(3, 'failed');
  let pushes = 0;
  const push = async () => { pushes++; };
  const change = { head_sha: 'b'.repeat(40), scope_tags: ['tests'] };
  assert.deepEqual(await pushWithStewardConsent(f.store, f.request(), push, change, QUIET), { pushed: false, decision: { mode: 'none', refusal: 'failure_breaker_tripped', code: null } });
  assert.equal(pushes, 0);
  assert.deepEqual((await f.ledger()).slice(-1), [{ ...stopped, head_sha: 'b'.repeat(40), scope_tags: ['tests'] }]);
  assert.deepEqual(await f.pauses(), [{ pr_number: 7, paused_by: 'steward:failure_breaker' }]);
});

test('while the pull request is paused by its failures, a new request is refused by the first gate and no budget is read', async t => {
  const f = await fixture(t);
  await f.consent();
  await f.rows(3, 'failed');
  await assessStewardAction(f.store, f.request(), QUIET);
  assert.deepEqual(await f.pauses(), [{ pr_number: 7, paused_by: 'steward:failure_breaker' }]);
  const budgetReads = async run => (await pgStatements(f.store, run)).seen.filter(sql => /count\(\*\)::int AS used/.test(sql)).length;
  assert.equal(await budgetReads(() => assessStewardAction(f.store, f.request())), 0);
  assert.deepEqual((await f.ledger()).slice(-1), [paused]);
  // The same request on a pull request that is not paused does read the budgets. Two of the three readings count rows;
  // the third reads the pull request's rows in order.
  assert.equal(await budgetReads(() => assessStewardAction(f.store, f.request({ pr_number: 9 }))), 2);
});

test('the pause and the ledger row of a stop are written together or not at all', async t => {
  const f = await fixture(t);
  await f.consent();
  await f.rows(3, 'failed');
  // The ledger cannot take the row of the stop: the pause is not left behind either.
  await f.store.pg.sql`ALTER TABLE steward_actions ADD CONSTRAINT fixture_no_stop CHECK (NOT (result = 'denied' AND reason = 'failure_breaker_tripped'))`;
  await assert.rejects(assessStewardAction(f.store, f.request()));
  assert.deepEqual(await f.pauses(), []);
  assert.equal((await f.ledger()).length, 3);
  await f.store.pg.sql`ALTER TABLE steward_actions DROP CONSTRAINT fixture_no_stop`;
  // The pause cannot be written: the row of the stop is not left behind either.
  await f.store.pg.sql`ALTER TABLE steward_pr_pauses ADD CONSTRAINT fixture_no_pause CHECK (paused_by <> 'steward:failure_breaker')`;
  await assert.rejects(assessStewardAction(f.store, f.request()));
  assert.deepEqual(await f.pauses(), []);
  assert.equal((await f.ledger()).length, 3);
});

test('a refusal code is kept only on an unknown write, and only from the fixed set', async t => {
  const f = await fixture(t);
  const id = await recordStewardAction(f.store.pg.sql, f.request(), 'unknown', { refusal: 'write_error', write_refusal_code: 'github_rate_limited', write_kind: 'comment' });
  const [kept] = await f.store.pg.sql`SELECT result, reason, write_refusal_code FROM steward_actions WHERE id = ${id}`;
  assert.deepEqual({ ...kept }, { result: 'unknown', reason: 'write_error', write_refusal_code: 'github_rate_limited' });
  // No other outcome keeps a code. It goes only with the refusal of a raised error, and no other code is taken: not one
  // the write exit does not raise on purpose, and not the text of an error.
  for (const [outcome, detail] of [
    ['denied', { refusal: 'paused', write_refusal_code: 'github_rate_limited' }],
    ['pushed', { write_kind: 'push', write_refusal_code: 'github_rate_limited' }],
    ['unknown', { refusal: 'fork_pull_request', write_refusal_code: 'github_rate_limited' }],
    ['unknown', { refusal: 'write_error', write_refusal_code: 'task_cancelled' }],
    ['unknown', { refusal: 'write_error', write_refusal_code: 'GitHub held the request back for an hour' }],
  ]) {
    await assert.rejects(recordStewardAction(f.store.pg.sql, f.request(), outcome, detail), error => error.status === 400 && error.code === 'invalid_steward_outcome');
  }
  assert.equal((await f.ledger()).length, 1);
});

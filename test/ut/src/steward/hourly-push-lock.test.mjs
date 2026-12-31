import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { TaskError } from '../../../../dist/agent/common.js';
import { pushWithStewardConsent, saveStewardAuthorization } from '../../../../dist/steward/authorizations.js';
import { readStewardBudgets, STEWARD_BUDGETS, STEWARD_LOCK_TIMEOUT_MS } from '../../../../dist/steward/limits.js';

// #572: the hour of a repository holds even when pushes start at the same moment. The hour is counted under the lock of the
// repository, and the row of a push is written before the push, so a push that has not returned yet is counted by the next
// one. Nothing here reaches GitHub.

const LIMIT = STEWARD_BUDGETS.repository_pushes_per_hour;

async function fixture(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 9)); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,?,'now')", store.secrets.seal({ token: 'fixture-bot-token' }, 'account:a'));
  await seed(store, "INSERT INTO repositories VALUES('r','fixture/r','10','a')");
  await seed(store, "INSERT INTO policies(repository_id,enabled,capability_ceiling,auto_merge_policy,direct_branch_writes,steward_enabled) VALUES('r',1,'merge','allow_all',1,1)");
  const request = (overrides = {}) => ({ repository_id: 'r', pr_number: 7, github_user_id: '501', capability: 'ci_failure_watch', fork: false, ...overrides });
  const consent = () => saveStewardAuthorization(store.pg.sql, { github_user_id: '501', repository_id: 'r', capabilities: ['ci_failure_watch'], updated_by: 'console-1' });
  const ledger = async () => (await store.pg.sql`SELECT pr_number, result, reason, write_kind, write_refusal_code, head_sha FROM steward_actions ORDER BY id`).map(row => ({ ...row }));
  const hour = async () => (await readStewardBudgets(store.pg.sql, { repository_id: 'r', pr_number: 7 })).repository_pushes;
  return { store, request, consent, ledger, hour };
}

/** A promise that `release` opens. A push waits on it, so that the test can look at the ledger while the push is on its way. */
const gate = () => {
  let open;
  const opened = new Promise(resolve => { open = resolve; });
  return { opened, release: () => open() };
};

const refused = refusal => ({ pushed: false, decision: { mode: 'none', refusal, code: null } });
const count = (items, pick) => items.filter(pick).length;

test('pushes that start at the same moment on different pull requests cannot take the hour of their repository past its limit', async t => {
  const f = await fixture(t);
  await f.consent();
  // Twenty pushes of twenty pull requests start together. No push returns before ten are on their way, so every push after
  // the tenth is checked while the ledger holds ten rows that say a push is on its way. Without the lock none of them would
  // see the others, and all twenty would be made.
  const returning = gate();
  const made = [];
  const outcomes = await Promise.all(Array.from({ length: 20 }, (_, index) => pushWithStewardConsent(f.store, f.request({ pr_number: index + 1 }), async () => {
    if (made.push(index + 1) === LIMIT) returning.release();
    await returning.opened;
    return 'pushed';
  })));

  assert.equal(made.length, LIMIT);
  assert.equal(new Set(made).size, LIMIT, 'each pull request is pushed at most once');
  assert.deepEqual(outcomes.filter(outcome => outcome.pushed), Array.from({ length: LIMIT }, () => ({ pushed: true, value: 'pushed' })));
  assert.deepEqual(outcomes.filter(outcome => !outcome.pushed), Array.from({ length: 20 - LIMIT }, () => refused('hourly_push_budget_exhausted')));
  assert.deepEqual(await f.hour(), { used: LIMIT, limit: LIMIT, exhausted: true });
  const ledger = await f.ledger();
  assert.equal(ledger.length, 20);
  assert.equal(count(ledger, row => row.result === 'pushed'), LIMIT);
  assert.equal(count(ledger, row => row.result === 'denied' && row.reason === 'hourly_push_budget_exhausted'), 20 - LIMIT);
});

test('a push is on the ledger before it is made, where the hour counts it, and its row says how the push ended', async t => {
  const f = await fixture(t);
  await f.consent();
  const head_sha = 'a'.repeat(40);
  const returning = gate();
  const started = gate();
  const pending = pushWithStewardConsent(f.store, f.request(), async () => { started.release(); await returning.opened; return 'done'; }, { head_sha });
  await started.opened;

  // The push has not returned. Its row is on the ledger all the same and says that the push is on its way, and the hour counts it.
  assert.deepEqual(await f.ledger(), [{ pr_number: 7, result: 'unknown', reason: 'push_in_flight', write_kind: 'push', write_refusal_code: null, head_sha }]);
  assert.deepEqual(await f.hour(), { used: 1, limit: LIMIT, exhausted: false });

  // The push returned: the same row now says so, and nothing else was written.
  returning.release();
  assert.deepEqual(await pending, { pushed: true, value: 'done' });
  assert.deepEqual(await f.ledger(), [{ pr_number: 7, result: 'pushed', reason: null, write_kind: 'push', write_refusal_code: null, head_sha }]);
  assert.deepEqual(await f.hour(), { used: 1, limit: LIMIT, exhausted: false });
});

test('a push that raised keeps a row that says the push may be out, with a code only when the error says nothing was written', async t => {
  const f = await fixture(t);
  await f.consent();
  // The write exit refused before anything was sent. The code is kept, so the hour does not count the attempt.
  await assert.rejects(pushWithStewardConsent(f.store, f.request({ pr_number: 1 }), async () => { throw new TaskError('github_rate_limited'); }),
    error => error instanceof TaskError && error.code === 'github_rate_limited');
  // Any other error may have left the push on GitHub. The row says so without a code, and the hour counts the push.
  await assert.rejects(pushWithStewardConsent(f.store, f.request({ pr_number: 2 }), async () => { throw new Error('socket hung up'); }), /socket hung up/);

  assert.deepEqual(await f.ledger(), [
    { pr_number: 1, result: 'unknown', reason: 'write_error', write_kind: 'push', write_refusal_code: 'github_rate_limited', head_sha: null },
    { pr_number: 2, result: 'unknown', reason: 'write_error', write_kind: 'push', write_refusal_code: null, head_sha: null },
  ]);
  assert.deepEqual(await f.hour(), { used: 1, limit: LIMIT, exhausted: false });
});

test('a push waits a fixed time for the hour of its repository; one that waited too long is refused, and the refusal is on record', async t => {
  const f = await fixture(t);
  await f.consent();
  // Another connection holds the lock of the hour for a while, as the reservation of another push does for a moment.
  const locked = gate();
  const holding = gate();
  const holder = f.store.pg.pool.begin(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'steward-hour:r'}, 0))`;
    locked.release();
    await holding.opened;
  });
  await locked.opened;

  let pushes = 0;
  const push = async () => { pushes++; return 'pushed'; };
  const before = Date.now();
  assert.deepEqual(await pushWithStewardConsent(f.store, f.request(), push), refused('hourly_push_budget_unconfirmed'));
  const waited = Date.now() - before;
  holding.release();
  await holder;

  assert.ok(waited >= STEWARD_LOCK_TIMEOUT_MS - 100, `waited ${waited} ms`);
  assert.equal(pushes, 0);
  assert.deepEqual(await f.ledger(), [{ pr_number: 7, result: 'denied', reason: 'hourly_push_budget_unconfirmed', write_kind: null, write_refusal_code: null, head_sha: null }]);
  assert.deepEqual(await f.hour(), { used: 0, limit: LIMIT, exhausted: false });
  // The hour was not used up; it could not be read for a moment. Once the lock is free again, a push is made.
  assert.deepEqual(await pushWithStewardConsent(f.store, f.request(), push), { pushed: true, value: 'pushed' });
  assert.equal(pushes, 1);
});

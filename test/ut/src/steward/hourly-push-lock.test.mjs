import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { TaskError } from '../../../../dist/agent/common.js';
import {
  assessStewardAction, isStewardPullRequestPaused, pauseStewardPullRequest, pushWithStewardConsent, recordStewardAction,
  revokeStewardAuthorization,
  saveStewardAuthorization, STEWARD_UNAUTHORIZED,
} from '../../../../dist/steward/authorizations.js';
import { readStewardBudgets, STEWARD_BUDGETS, STEWARD_LOCK_TIMEOUT_MS } from '../../../../dist/steward/limits.js';

// Where GitHub is for a request that pauses the pull request as it arrives or as its push is reserved: the comment that
// tells the author of the pause goes to an address that answers nothing, so these cases stay on what they are about.
const QUIET = { apiUrl: 'http://127.0.0.1:9' };

// #572: the hour of a repository holds even when pushes start at the same moment. The hour is counted under the lock of the
// repository, and the row of a push is written before the push, so a push that has not returned yet is counted by the next
// one. The gates are read under that lock as well: a pause, a withdrawn consent, a steward switched off, or the breaker
// tripping for the same pull request stops a push that waited for the lock. Nothing here reaches GitHub.

const LIMIT = STEWARD_BUDGETS.repository_pushes_per_hour;
const LOCK = 'steward-hour:r';
const deniedRow = (pr_number, reason) => ({ pr_number, result: 'denied', reason, write_kind: null, write_refusal_code: null, head_sha: null });
const hourUnused = { used: 0, limit: LIMIT, exhausted: false };

/**
 * The fixture store of this file. Its pool has as many connections as the test needs at once: a push that waits for the lock
 * holds one, so a pool smaller than the number of pushes would take the turns that the lock is here to take, and the test
 * would no longer tell the two apart.
 */
async function fixture(t, options = {}) {
  const store = await openStore(':memory:', Buffer.alloc(32, 9), options); t.after(() => store.close());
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

/**
 * Holds the lock of the repository's hour from another connection until `release` is called, as the reservation of another
 * push of the repository does for a moment.
 */
async function holdTheLock(store) {
  const locked = gate();
  const holding = gate();
  const holder = store.pg.pool.begin(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${LOCK}, 0))`;
    locked.release();
    await holding.opened;
  });
  await locked.opened;
  return { holder, release: async () => { holding.release(); await holder; } };
}

/**
 * Waits until a session of this database waits for a lock and does not have it: then the push is waiting for the lock of the
 * hour, and whatever the test commits next is committed during that wait.
 */
async function untilALockIsWaitedFor(store) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const [row] = await store.pg.sql`SELECT count(*)::int AS waiting FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE l.locktype = 'advisory' AND NOT l.granted AND a.datname = current_database()`;
    if (row.waiting > 0) return;
    assert.ok(Date.now() < deadline, 'no push waited for the lock of the hour');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('pushes that start at the same moment on different pull requests cannot take the hour of their repository past its limit', async t => {
  const f = await fixture(t, { poolMax: 20 });
  await f.consent();
  // Twenty pushes of twenty pull requests start together, each on a connection of its own. No push returns before ten are on
  // their way, so every push after the tenth is checked while the ledger holds ten rows that say a push is on its way.
  // Without the lock none of them would see the others, and all twenty would be made.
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
  const held = await holdTheLock(f.store);

  let pushes = 0;
  const push = async () => { pushes++; return 'pushed'; };
  const before = Date.now();
  assert.deepEqual(await pushWithStewardConsent(f.store, f.request(), push), refused('hourly_push_budget_unconfirmed'));
  const waited = Date.now() - before;
  await held.release();

  assert.ok(waited >= STEWARD_LOCK_TIMEOUT_MS - 100, `waited ${waited} ms`);
  assert.equal(pushes, 0);
  assert.deepEqual(await f.ledger(), [deniedRow(7, 'hourly_push_budget_unconfirmed')]);
  assert.deepEqual(await f.hour(), hourUnused);
  // The hour was not used up; it could not be read for a moment. Once the lock is free again, a push is made.
  assert.deepEqual(await pushWithStewardConsent(f.store, f.request(), push), { pushed: true, value: 'pushed' });
  assert.equal(pushes, 1);
});

test('a push whose wait for the lock is cancelled by a shorter statement timeout is refused as unconfirmed, and the refusal is on record', async t => {
  // Two connections are enough: one holds the lock, and the other is the only one left for everything the push does.
  const f = await fixture(t, { poolMax: 2 });
  await f.consent();
  const held = await holdTheLock(f.store);
  // The statement timeout of a deployment is a setting of the session. It is set on the connection that is left, shorter
  // than the lock timeout, so that it is the one that ends the wait.
  await f.store.pg.transaction(async sql => { await sql`SET statement_timeout = 500`; });

  let pushes = 0;
  const push = async () => { pushes++; return 'pushed'; };
  const before = Date.now();
  assert.deepEqual(await pushWithStewardConsent(f.store, f.request(), push), refused('hourly_push_budget_unconfirmed'));
  const waited = Date.now() - before;
  await held.release();

  // The statement timeout ended the wait. The lock timeout, five seconds, was still far away.
  assert.ok(waited >= 400, `waited ${waited} ms`);
  assert.ok(waited < STEWARD_LOCK_TIMEOUT_MS - 100, `waited ${waited} ms`);
  assert.equal(pushes, 0);
  assert.deepEqual(await f.ledger(), [deniedRow(7, 'hourly_push_budget_unconfirmed')]);
  assert.deepEqual(await f.hour(), hourUnused);
  // The hour was not used up. Once the lock is free again, a push is made.
  assert.deepEqual(await pushWithStewardConsent(f.store, f.request(), push), { pushed: true, value: 'pushed' });
  assert.equal(pushes, 1);
});

test('two pushes that start together on a pull request with three failures in a row are both stopped: one trips the breaker, the other meets the pause', async t => {
  const f = await fixture(t);
  await f.consent();
  // Three actions failed in a row, and nothing is paused yet: the next push is what trips the breaker.
  await f.store.pg.sql`INSERT INTO steward_actions(repository_id,pr_number,kind,github_user_id,result)
    SELECT 'r',7,'ci_failure_watch','501','failed' FROM generate_series(1,${STEWARD_BUDGETS.consecutive_failures})`;

  let pushes = 0;
  const push = async () => { pushes++; return 'pushed'; };
  const outcomes = await Promise.all([pushWithStewardConsent(f.store, f.request(), push, {}, QUIET), pushWithStewardConsent(f.store, f.request(), push, {}, QUIET)]);

  // Both passed the gates before the lock. The first push under the lock sees the three failures and pauses the pull request.
  // The second one sees no failure after that pause, so the budgets let it through: it is the pause, read again under the
  // lock, that stops it. Which of the two is first under the lock is not fixed, so the outcomes are compared as a set; the
  // ledger, read in order, names the breaker first.
  assert.equal(pushes, 0);
  assert.deepEqual(outcomes.map(outcome => outcome.decision.refusal).sort(), ['failure_breaker_tripped', 'paused']);
  assert.ok(outcomes.every(outcome => !outcome.pushed && outcome.decision.mode === 'none' && outcome.decision.code === null));
  const stops = (await f.ledger()).filter(row => row.result === 'denied');
  assert.deepEqual(stops, [deniedRow(7, 'failure_breaker_tripped'), deniedRow(7, 'paused')]);
  assert.equal(await isStewardPullRequestPaused(f.store.pg.sql, f.request()), true);
  assert.deepEqual(await f.hour(), hourUnused);
});

for (const [stopped, change, decision] of [
  ['paused', f => pauseStewardPullRequest(f.store.pg.sql, { repository_id: 'r', pr_number: 7, paused_by: 'console-1' }), { mode: 'none', refusal: 'paused', code: null }],
  ['refused its consent', f => revokeStewardAuthorization(f.store.pg.sql, '501', 'r'), { mode: 'suggestion', refusal: 'no_authorization', code: STEWARD_UNAUTHORIZED }],
  ['left with the steward switched off', f => f.store.pg.sql`UPDATE policies SET steward_enabled = 0 WHERE repository_id = 'r'`, { mode: 'suggestion', refusal: 'steward_disabled', code: STEWARD_UNAUTHORIZED }],
]) {
  test(`a push that waits for the lock of its hour is stopped when its pull request is ${stopped} during the wait`, async t => {
    const f = await fixture(t);
    await f.consent();
    const held = await holdTheLock(f.store);
    let pushes = 0;
    const pending = pushWithStewardConsent(f.store, f.request(), async () => { pushes++; return 'pushed'; });
    await untilALockIsWaitedFor(f.store);

    // The push passed the gates and now waits for the lock. The change is committed during that wait, before the lock is released.
    await change(f);
    await held.release();

    assert.deepEqual(await pending, { pushed: false, decision });
    assert.equal(pushes, 0);
    assert.deepEqual(await f.ledger(), [deniedRow(7, decision.refusal)]);
    assert.deepEqual(await f.hour(), hourUnused);
  });
}

test('a request that meets three failures in a row is stopped under the lock of the hour: after the reservation it waited for, or without the lock when the wait ends first', async t => {
  const f = await fixture(t);
  await f.consent();
  const sql = f.store.pg.sql;
  const pausedBy = async () => (await sql`SELECT pr_number, paused_by FROM steward_pr_pauses ORDER BY pr_number`).map(row => ({ ...row }));
  const stopped = pr_number => deniedRow(pr_number, 'failure_breaker_tripped');
  // Three failed actions on a pull request that nothing has stopped yet: the run is complete, and the next request trips the breaker.
  const failures = pr_number => Promise.all(Array.from({ length: 3 }, () => recordStewardAction(sql, f.request({ pr_number }), 'failed', { write_kind: 'push' })));
  await failures(7);

  // Another transaction of the repository holds the lock of the hour, as the reservation of a push does for a moment. The
  // request waits for it, and nothing of its stop is on record while it waits.
  const locked = gate(), holding = gate();
  const holder = f.store.pg.pool.begin(async transaction => {
    await transaction`SELECT pg_advisory_xact_lock(hashtextextended(${LOCK}, 0))`;
    locked.release();
    await holding.opened;
    // The reservation writes the row of its push before it ends.
    await recordStewardAction(transaction, f.request({ pr_number: 8 }), 'unknown', { refusal: 'push_in_flight', write_kind: 'push' });
  });
  await locked.opened;
  const assessing = assessStewardAction(f.store, f.request(), QUIET);
  await untilALockIsWaitedFor(f.store);
  assert.deepEqual(await pausedBy(), []);
  assert.equal((await f.ledger()).length, 3);

  // The reservation ends. The stop is written after it: its pause and its row come behind the row of the reservation.
  holding.release();
  await holder;
  assert.deepEqual(await assessing, { mode: 'none', refusal: 'failure_breaker_tripped', code: null });
  assert.deepEqual((await f.ledger()).slice(-2), [
    { pr_number: 8, result: 'unknown', reason: 'push_in_flight', write_kind: 'push', write_refusal_code: null, head_sha: null },
    stopped(7),
  ]);
  assert.deepEqual(await pausedBy(), [{ pr_number: 7, paused_by: 'steward:failure_breaker' }]);

  // The lock is not had in time. The pull request is stopped all the same, without the lock.
  await failures(9);
  const held = await holdTheLock(f.store);
  const before = Date.now();
  assert.deepEqual(await assessStewardAction(f.store, f.request({ pr_number: 9 }), QUIET), { mode: 'none', refusal: 'failure_breaker_tripped', code: null });
  const waited = Date.now() - before;
  await held.release();
  assert.ok(waited >= STEWARD_LOCK_TIMEOUT_MS - 100, `waited ${waited} ms`);
  assert.deepEqual((await f.ledger()).slice(-1), [stopped(9)]);
  assert.deepEqual(await pausedBy(), [{ pr_number: 7, paused_by: 'steward:failure_breaker' }, { pr_number: 9, paused_by: 'steward:failure_breaker' }]);
});

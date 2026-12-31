import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {
  STEWARD_CAPABILITIES,
  STEWARD_UNAUTHORIZED,
  assessStewardAction,
  decideStewardAction,
  hasStewardConsent,
  listStewardAuthorizations,
  pauseStewardPullRequest,
  pushWithStewardConsent,
  recordStewardAction,
  raiseStewardWriteRefusal,
  resumeStewardPullRequest,
  revokeStewardAuthorization,
  saveStewardAuthorization,
  StewardWriteRefused,
  stewardBreakerComment,
  tellStewardAuthorOfPause,
} from '../../../../dist/steward/authorizations.js';
import { TaskError } from '../../../../dist/agent/common.js';
import { readStewardBudgets, stewardFailuresInARow } from '../../../../dist/steward/limits.js';

// #47: a person's consent to the steward, the two gates every request passes, and what a withdrawn consent does to a push
// that was about to happen. Nothing here reaches GitHub: the two cases that count the comment of a pause send it to a server
// on loopback.

const refusal = (status, code) => error => error.status === status && error.code === code;

async function fixture(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 9)); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,?,'now')", store.secrets.seal({ token: 'fixture-bot-token' }, 'account:a'));
  await seed(store, "INSERT INTO repositories VALUES('r','fixture/r','10','a')");
  await seed(store, "INSERT INTO policies(repository_id,enabled,capability_ceiling,auto_merge_policy,direct_branch_writes,steward_enabled) VALUES('r',1,'merge','allow_all',1,0)");
  const steward = enabled => seed(store, 'UPDATE policies SET steward_enabled=? WHERE repository_id=?', enabled ? 1 : 0, 'r');
  const request = (overrides = {}) => ({ repository_id: 'r', pr_number: 7, github_user_id: '501', capability: 'ci_failure_watch', fork: false, ...overrides });
  const consent = (capabilities, githubUserId = '501') => saveStewardAuthorization(store.pg.sql, { github_user_id: githubUserId, repository_id: 'r', capabilities, updated_by: 'console-1' });
  const ledger = async () => (await store.pg.sql`SELECT pr_number, kind, github_user_id, head_sha, scope_tags, result, reason FROM steward_actions ORDER BY id`).map(row => ({ ...row }));
  return { store, steward, request, consent, ledger };
}

test('a consent covers exactly the capabilities named, on one repository, for one person', async t => {
  const f = await fixture(t);
  assert.deepEqual(STEWARD_CAPABILITIES, ['ci_failure_watch', 'conflict_sync', 'simple_review_fix']);

  // The first save creates the consent with the named capabilities; the other two stay withdrawn.
  const saved = await f.consent(['ci_failure_watch', 'simple_review_fix']);
  assert.deepEqual(saved, {
    repository_id: 'r', ci_failure_watch: true, conflict_sync: false, simple_review_fix: true, updated_by: 'console-1', updated_at: saved.updated_at,
  });
  assert.equal(await hasStewardConsent(f.store.pg.sql, { repository_id: 'r', github_user_id: '501', capability: 'ci_failure_watch' }), true);
  assert.equal(await hasStewardConsent(f.store.pg.sql, { repository_id: 'r', github_user_id: '501', capability: 'conflict_sync' }), false);

  // Saving again sets exactly the capabilities named: the one left out is withdrawn, and the change is on record.
  const changed = await f.consent(['conflict_sync']);
  assert.deepEqual([changed.ci_failure_watch, changed.conflict_sync, changed.simple_review_fix, changed.updated_by], [false, true, false, 'console-1']);

  // Another person's consent is neither listed nor read for this person.
  await f.consent(['ci_failure_watch'], '777');
  assert.deepEqual((await listStewardAuthorizations(f.store.pg.sql, '501')).map(row => row.repository_id), ['r']);
  assert.equal((await listStewardAuthorizations(f.store.pg.sql, '888')).length, 0);
  assert.equal(await hasStewardConsent(f.store.pg.sql, { repository_id: 'r', github_user_id: '888', capability: 'conflict_sync' }), false);

  // An empty consent is not a consent: the row is removed instead.
  await assert.rejects(() => f.consent([]), error => error.code === '23514');
  assert.equal((await listStewardAuthorizations(f.store.pg.sql, '501')).length, 1);
});

test('both gates are needed: the project switch is read first, then the consent, and either refusal is the same code', async t => {
  const f = await fixture(t);
  await f.consent(['ci_failure_watch']);

  // The project did not switch the steward on: the consent alone is not enough.
  const off = await decideStewardAction(f.store, f.request());
  assert.deepEqual(off, { mode: 'suggestion', refusal: 'steward_disabled', code: STEWARD_UNAUTHORIZED });

  // The project switched it on, but the author consented to another capability.
  await f.steward(true);
  const other = await decideStewardAction(f.store, f.request({ capability: 'conflict_sync' }));
  assert.deepEqual(other, { mode: 'suggestion', refusal: 'no_authorization', code: STEWARD_UNAUTHORIZED });
  // ... or never consented at all.
  assert.deepEqual(await decideStewardAction(f.store, f.request({ github_user_id: '999' })), other);

  // With neither gate, the project switch is the reason on record: it is read first.
  await f.steward(false);
  assert.deepEqual(await decideStewardAction(f.store, f.request({ github_user_id: '999' })), off);

  // Both gates: the steward may push a pull request of this person, for this capability, in this repository.
  await f.steward(true);
  assert.deepEqual(await decideStewardAction(f.store, f.request()), { mode: 'push', refusal: null, code: null });
  assert.equal((await decideStewardAction(f.store, f.request({ repository_id: 'other' }))).refusal, 'steward_disabled');
  assert.equal((await decideStewardAction(f.store, f.request({ capability: 'simple_review_fix' }))).refusal, 'no_authorization');

  // A malformed request is refused before anything is read.
  await assert.rejects(() => decideStewardAction(f.store, f.request({ capability: 'approve' })), refusal(400, 'invalid_capability'));
  await assert.rejects(() => decideStewardAction(f.store, f.request({ pr_number: 0 })), refusal(400, 'invalid_pull_request'));
  await assert.rejects(() => decideStewardAction(f.store, f.request({ github_user_id: '' })), refusal(400, 'invalid_request'));
});

test('a pull request from a fork is never pushed to, with every consent in place', async t => {
  const f = await fixture(t);
  await f.steward(true);
  await f.consent(['ci_failure_watch']);
  assert.deepEqual(await decideStewardAction(f.store, f.request({ fork: true })), { mode: 'suggestion', refusal: 'fork_pull_request', code: 'fork_pull_request' });
  // Without a gate the missing gate is the reason on record; the fork adds nothing to it.
  assert.equal((await decideStewardAction(f.store, f.request({ fork: true, github_user_id: '999' }))).refusal, 'no_authorization');
});

test('a paused pull request gets nothing from the steward until a person resumes it', async t => {
  const f = await fixture(t);
  await f.steward(true);
  await f.consent(['ci_failure_watch']);
  const pullRequest = { repository_id: 'r', pr_number: 7 };

  // Paused with every gate in place: nothing at all, not even a suggestion.
  await pauseStewardPullRequest(f.store.pg.sql, { ...pullRequest, paused_by: 'console-1' });
  const paused = { mode: 'none', refusal: 'paused', code: null };
  assert.deepEqual(await decideStewardAction(f.store, f.request()), paused);
  // Another pull request of the same person is not paused.
  assert.equal((await decideStewardAction(f.store, f.request({ pr_number: 8 }))).mode, 'push');

  // A new request on a paused pull request leaves a ledger row that says why nothing was done.
  assert.deepEqual(await assessStewardAction(f.store, f.request()), paused);
  assert.deepEqual(await f.ledger(), [{ pr_number: 7, kind: 'ci_failure_watch', github_user_id: '501', head_sha: null, scope_tags: [], result: 'denied', reason: 'paused' }]);
  // A request that may go on writes no row here: the row is written when the outcome is known.
  assert.equal((await assessStewardAction(f.store, f.request({ pr_number: 8 }))).mode, 'push');
  assert.equal((await f.ledger()).length, 1);

  // Pausing again keeps who paused it first. Resuming is a person's act, and only then does the steward push again.
  await pauseStewardPullRequest(f.store.pg.sql, { ...pullRequest, paused_by: 'console-2' });
  assert.equal((await f.store.pg.sql`SELECT paused_by FROM steward_pr_pauses`)[0].paused_by, 'console-1');
  assert.equal(await resumeStewardPullRequest(f.store.pg.sql, { ...pullRequest, pr_number: 9 }), false);
  assert.equal(await resumeStewardPullRequest(f.store.pg.sql, pullRequest), true);
  assert.equal((await decideStewardAction(f.store, f.request())).mode, 'push');
  assert.equal(await resumeStewardPullRequest(f.store.pg.sql, pullRequest), false);
});

test('a push happens only while the consent still holds at the moment it is about to happen', async t => {
  const f = await fixture(t);
  await f.steward(true);
  await f.consent(['ci_failure_watch']);
  const change = { head_sha: 'a'.repeat(40), scope_tags: ['test-only'] };
  let pushes = 0;
  const push = async () => { pushes++; return 'pushed'; };
  const made = { pr_number: 7, kind: 'ci_failure_watch', github_user_id: '501', head_sha: 'a'.repeat(40), scope_tags: ['test-only'], result: 'pushed', reason: null };

  // The gates hold: the push runs, and its row is on the ledger once it returned.
  assert.deepEqual(await pushWithStewardConsent(f.store, f.request(), push, change), { pushed: true, value: 'pushed' });
  assert.equal(pushes, 1);
  assert.deepEqual(await f.ledger(), [made]);

  // The consent is withdrawn while the action is on its way: the push is not even attempted, and the stop is on record.
  await revokeStewardAuthorization(f.store.pg.sql, '501', 'r');
  const stopped = await pushWithStewardConsent(f.store, f.request(), push, change);
  assert.deepEqual(stopped, { pushed: false, decision: { mode: 'suggestion', refusal: 'no_authorization', code: STEWARD_UNAUTHORIZED } });
  assert.equal(pushes, 1);
  assert.deepEqual(await f.ledger(), [made, { ...made, result: 'denied', reason: 'no_authorization' }]);

  // Withdrawing again has nothing left to withdraw; a fork or a pause stops the push the same way.
  assert.equal(await revokeStewardAuthorization(f.store.pg.sql, '501', 'r'), false);
  await f.consent(['ci_failure_watch']);
  assert.equal((await pushWithStewardConsent(f.store, f.request({ fork: true }), push)).pushed, false);
  await pauseStewardPullRequest(f.store.pg.sql, { repository_id: 'r', pr_number: 7, paused_by: 'console-1' });
  assert.equal((await pushWithStewardConsent(f.store, f.request(), push)).decision.refusal, 'paused');
  assert.equal(pushes, 1);
  assert.deepEqual((await f.ledger()).map(row => [row.result, row.reason]), [['pushed', null], ['denied', 'no_authorization'], ['denied', 'fork_pull_request'], ['denied', 'paused']]);
});

test('the ledger keeps the reason of every refusal and the head and scope of every decision', async t => {
  const f = await fixture(t);
  const sql = f.store.pg.sql;
  const head = 'b'.repeat(40);

  // A decision that may push has no reason; one refused has exactly the reason of its refusal. A row that describes a
  // write also says whether it was a push or a comment; a decision does not.
  await recordStewardAction(sql, f.request(), 'allowed', { head_sha: head, scope_tags: ['mainline-sync'] });
  await recordStewardAction(sql, f.request({ pr_number: 8 }), 'suggested', { refusal: 'steward_disabled', write_kind: 'comment' });
  await recordStewardAction(sql, f.request({ pr_number: 9 }), 'unknown', { refusal: 'no_authorization', write_kind: 'push' });
  assert.deepEqual(await f.ledger(), [
    { pr_number: 7, kind: 'ci_failure_watch', github_user_id: '501', head_sha: head, scope_tags: ['mainline-sync'], result: 'allowed', reason: null },
    { pr_number: 8, kind: 'ci_failure_watch', github_user_id: '501', head_sha: null, scope_tags: [], result: 'suggested', reason: 'steward_disabled' },
    { pr_number: 9, kind: 'ci_failure_watch', github_user_id: '501', head_sha: null, scope_tags: [], result: 'unknown', reason: 'no_authorization' },
  ]);
  // The ledger function refuses a row whose outcome and reason do not go together: a refusal without its reason, or a
  // push that never happened carrying one. A write of unknown outcome counts with the refusals. It also refuses a write
  // that does not say whether it was a push or a comment, a row where nothing was written but that says so, and a word
  // that is neither.
  await assert.rejects(() => recordStewardAction(sql, f.request(), 'denied'), refusal(400, 'invalid_steward_outcome'));
  await assert.rejects(() => recordStewardAction(sql, f.request(), 'unknown'), refusal(400, 'invalid_steward_outcome'));
  await assert.rejects(() => recordStewardAction(sql, f.request(), 'pushed', { refusal: 'paused', write_kind: 'push' }), refusal(400, 'invalid_steward_outcome'));
  for (const [outcome, detail] of [['pushed', {}], ['failed', {}], ['denied', { refusal: 'paused', write_kind: 'push' }], ['pushed', { write_kind: 'merge' }]]) {
    await assert.rejects(() => recordStewardAction(sql, f.request(), outcome, detail), refusal(400, 'invalid_steward_outcome'));
  }
  assert.equal((await f.ledger()).length, 3);

  // The table itself refuses a head that is not a full commit id, and a refusal without a reason.
  await assert.rejects(() => sql`INSERT INTO steward_actions (repository_id, pr_number, kind, github_user_id, head_sha, result) VALUES ('r', 7, 'ci_failure_watch', '501', 'abc', 'allowed')`, error => error.code === '23514');
  await assert.rejects(() => sql`INSERT INTO steward_actions (repository_id, pr_number, kind, github_user_id, result) VALUES ('r', 7, 'ci_failure_watch', '501', 'denied')`, error => error.code === '23514');
  await assert.rejects(() => sql`INSERT INTO steward_actions (repository_id, pr_number, kind, github_user_id, result) VALUES ('r', 7, 'ci_failure_watch', '501', 'unknown')`, error => error.code === '23514');
  // ... a write that is neither a push nor a comment, and a kind on a row where nothing was written.
  await assert.rejects(() => sql`INSERT INTO steward_actions (repository_id, pr_number, kind, github_user_id, result, write_kind) VALUES ('r', 7, 'ci_failure_watch', '501', 'pushed', 'merge')`, error => error.code === '23514');
  await assert.rejects(() => sql`INSERT INTO steward_actions (repository_id, pr_number, kind, github_user_id, result, reason, write_kind) VALUES ('r', 7, 'ci_failure_watch', '501', 'denied', 'paused', 'push')`, error => error.code === '23514');
  // ... a capability or a result outside the vocabulary, and a pull request number below 1.
  for (const [kind, result] of [['approve', 'allowed'], ['ci_failure_watch', 'merged']]) {
    await assert.rejects(() => sql`INSERT INTO steward_actions (repository_id, pr_number, kind, github_user_id, result) VALUES ('r', 7, ${kind}, '501', ${result})`, error => error.code === '23514');
  }
  await assert.rejects(() => sql`INSERT INTO steward_actions (repository_id, pr_number, kind, github_user_id, result) VALUES ('r', 0, 'ci_failure_watch', '501', 'allowed')`, error => error.code === '23514');
});

test('a refusal the write exit returned as a value settles the push with the code the write exit gave, as far as that code goes', async t => {
  const f = await fixture(t);
  await f.steward(true);
  await f.consent(['ci_failure_watch']);
  const sql = f.store.pg.sql;
  const settled = async pr => (await sql`SELECT result, reason, write_kind, write_refusal_code FROM steward_actions WHERE pr_number = ${pr} ORDER BY id`).map(row => ({ ...row }));
  // The pushes of the repository in the hour, the actions of the pull request in the day, and its failures in a row.
  const budgets = async pr => {
    const read = await readStewardBudgets(sql, { repository_id: 'r', pr_number: pr });
    return [read.repository_pushes.used, read.pull_request_actions.used, read.consecutive_failures.used];
  };

  // The write exit refused before it sent anything, and says so with its code. The push raises instead of returning that
  // answer, and the caller gets the error.
  await assert.rejects(
    pushWithStewardConsent(f.store, f.request({ pr_number: 7 }), async () => raiseStewardWriteRefusal({ error: 'github_write_tier_insufficient', detail: 'Nothing was sent.' })),
    error => error instanceof StewardWriteRefused && error.code === 'github_write_tier_insufficient',
  );
  assert.deepEqual(await settled(7), [{ result: 'unknown', reason: 'write_error', write_kind: 'push', write_refusal_code: 'github_write_tier_insufficient' }]);
  // Nothing was written, so the hour and the day do not count the attempt. The run of failures does: the write did not go out.
  assert.deepEqual(await budgets(7), [0, 0, 1]);
  // The ledger function still takes none but the fixed codes: the wider code is kept only where the row of a push is settled.
  await assert.rejects(recordStewardAction(sql, f.request({ pr_number: 7 }), 'unknown', { refusal: 'write_error', write_kind: 'push', write_refusal_code: 'github_write_tier_insufficient' }),
    refusal(400, 'invalid_steward_outcome'));

  // The write exit could not confirm the write. The push raises without a code, and the attempt counts against all three budgets.
  await assert.rejects(
    pushWithStewardConsent(f.store, f.request({ pr_number: 8 }), async () => raiseStewardWriteRefusal({ error: 'github_write_unknown', unknown: true, detail: 'An earlier call with this key may have reached GitHub.' })),
    error => error instanceof StewardWriteRefused && error.code === null,
  );
  assert.deepEqual(await settled(8), [{ result: 'unknown', reason: 'write_error', write_kind: 'push', write_refusal_code: null }]);
  assert.deepEqual(await budgets(8), [1, 1, 1]);

  // A rate limit the write exit raised is settled with its code, as before.
  await assert.rejects(pushWithStewardConsent(f.store, f.request({ pr_number: 9 }), async () => { throw new TaskError('github_rate_limited'); }),
    error => error instanceof TaskError && error.code === 'github_rate_limited');
  assert.deepEqual(await settled(9), [{ result: 'unknown', reason: 'write_error', write_kind: 'push', write_refusal_code: 'github_rate_limited' }]);
  // The hour is the repository's: it counts the unconfirmed push of the other pull request, and not this attempt.
  assert.deepEqual(await budgets(9), [1, 0, 1]);

  // An answer that is a result goes through unchanged, and so does a result whose field named like an error is no code.
  assert.deepEqual(raiseStewardWriteRefusal({ result: 'ok', status: 201 }), { result: 'ok', status: 201 });
  assert.equal(raiseStewardWriteRefusal({ result: { error: 'quota' } }).result.error, 'quota');
  assert.equal(raiseStewardWriteRefusal(null), null);
});

// Where the comment of the breaker would go, in these tests: a port nothing listens on, so that the comment is not posted
// and the test makes no request to GitHub. Whether the comment is posted is tested where the write exit reaches a fixture.
const QUIET = { apiUrl: 'http://127.0.0.1:9' };
const failing = async () => { throw new Error('GitHub did not answer'); };

test('the third failed push in a row pauses the pull request as that failure is recorded, with no further request', async t => {
  const f = await fixture(t);
  await f.steward(true);
  await f.consent(['ci_failure_watch']);
  const sql = f.store.pg.sql;
  const pauses = async () => (await sql`SELECT pr_number, paused_by FROM steward_pr_pauses ORDER BY pr_number`).map(row => ({ ...row }));
  const ledger = async () => (await f.ledger()).map(row => [row.result, row.reason]);
  const failed = (push = pushWithStewardConsent) => assert.rejects(push(f.store, f.request(), failing, {}, QUIET), /GitHub did not answer/);

  // Two failures in a row pause nothing.
  for (let attempt = 0; attempt < 2; attempt++) await failed();
  assert.deepEqual(await pauses(), []);
  // A push that goes out ends the run of failures, so two more failures after it still pause nothing.
  assert.deepEqual(await pushWithStewardConsent(f.store, f.request(), async () => 'pushed'), { pushed: true, value: 'pushed' });
  for (let attempt = 0; attempt < 2; attempt++) await failed();
  assert.deepEqual(await pauses(), []);

  // The third failure in a row pauses the pull request and puts the reason on the ledger, in the same transaction as the
  // failure itself: no further request is needed for the steward to leave the pull request alone.
  await failed();
  assert.deepEqual(await pauses(), [{ pr_number: 7, paused_by: 'steward:failure_breaker' }]);
  assert.deepEqual(await ledger(), [['unknown', 'write_error'], ['unknown', 'write_error'], ['pushed', null],
    ['unknown', 'write_error'], ['unknown', 'write_error'], ['unknown', 'write_error'], ['denied', 'failure_breaker_tripped']]);
  // The push's own error is still the one the caller gets, and the pause holds from now on.
  assert.equal((await decideStewardAction(f.store, f.request())).refusal, 'paused');
});

test('a failure and the pause it causes are written together: when the pause cannot be recorded, the failure is not settled either', async t => {
  const f = await fixture(t);
  await f.steward(true);
  await f.consent(['ci_failure_watch']);
  const sql = f.store.pg.sql;
  const pauses = async () => (await sql`SELECT pr_number, paused_by FROM steward_pr_pauses ORDER BY pr_number`).map(row => ({ ...row }));
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(pushWithStewardConsent(f.store, f.request(), failing, {}, QUIET), /GitHub did not answer/);
  }
  // The ledger cannot take the row of the stop. The pause is not left behind, and the failure stays as it was written, a
  // push on its way, which counts against every budget. The caller still gets the push's own error.
  await sql`ALTER TABLE steward_actions ADD CONSTRAINT fixture_no_stop CHECK (NOT (result = 'denied' AND reason = 'failure_breaker_tripped'))`;
  try {
    await assert.rejects(pushWithStewardConsent(f.store, f.request(), failing, {}, QUIET), /GitHub did not answer/);
    assert.deepEqual(await pauses(), []);
    assert.deepEqual((await f.ledger()).map(row => [row.result, row.reason]), [['unknown', 'write_error'], ['unknown', 'write_error'], ['unknown', 'push_in_flight']]);
  } finally {
    await sql`ALTER TABLE steward_actions DROP CONSTRAINT fixture_no_stop`;
  }
  // The author is told only about a pause that stands.
  assert.deepEqual(await tellStewardAuthorOfPause(f.store, f.request(), QUIET), { sent: false, error: 'steward_pull_request_not_paused' });
});

// A push that stays on its way until the test lets it end. `begun` is resolved once the ledger reserved the row of the push and the push began.
const held = () => {
  let release, begin;
  const released = new Promise(resolve => { release = resolve; }), begun = new Promise(resolve => { begin = resolve; });
  return { begun, release, push: async () => { begin(); await released; return 'pushed'; } };
};

test('a push still on its way is not a failure yet: two pushes in flight and one failed push pause nothing, and the next request is allowed once they went out', async t => {
  const f = await fixture(t);
  await f.steward(true);
  await f.consent(['ci_failure_watch']);
  const sql = f.store.pg.sql;
  const pauses = async () => (await sql`SELECT pr_number, paused_by FROM steward_pr_pauses ORDER BY pr_number`).map(row => ({ ...row }));
  const ledger = async () => (await f.ledger()).map(row => [row.result, row.reason]);
  const first = held(), second = held();
  const inFlight = [pushWithStewardConsent(f.store, f.request(), first.push, {}, QUIET), pushWithStewardConsent(f.store, f.request(), second.push, {}, QUIET)];
  await Promise.all([first.begun, second.begun]);
  // The third push fails while the other two are on their way. Alone, it is the first failure of a run, not the third.
  await assert.rejects(pushWithStewardConsent(f.store, f.request(), failing, {}, QUIET), /GitHub did not answer/);
  assert.deepEqual(await pauses(), []);
  assert.deepEqual(await ledger(), [['unknown', 'push_in_flight'], ['unknown', 'push_in_flight'], ['unknown', 'write_error']]);
  // The two pushes end well, which ends what run of failures there was: the next request is allowed.
  first.release(); second.release();
  assert.deepEqual(await Promise.all(inFlight), [{ pushed: true, value: 'pushed' }, { pushed: true, value: 'pushed' }]);
  assert.deepEqual(await ledger(), [['pushed', null], ['pushed', null], ['unknown', 'write_error']]);
  assert.equal((await assessStewardAction(f.store, f.request())).mode, 'push');
});

test('a row on its way counts when a request arrives, as before: a request that comes while two pushes are still in flight after a failed push is refused by the run of failures', async t => {
  const f = await fixture(t);
  await f.steward(true);
  await f.consent(['ci_failure_watch']);
  const sql = f.store.pg.sql;
  const pauses = async () => (await sql`SELECT pr_number, paused_by FROM steward_pr_pauses ORDER BY pr_number`).map(row => ({ ...row }));
  const first = held(), second = held();
  const inFlight = [pushWithStewardConsent(f.store, f.request(), first.push, {}, QUIET), pushWithStewardConsent(f.store, f.request(), second.push, {}, QUIET)];
  await Promise.all([first.begun, second.begun]);
  await assert.rejects(pushWithStewardConsent(f.store, f.request(), failing, {}, QUIET), /GitHub did not answer/);
  // A push left on its way by a process that stopped is never told how it ended, and a request cannot tell it from a live
  // one: both count when a request arrives. The refusal pauses the pull request as it is recorded.
  // The request that trips the breaker tells the author of the pause; GitHub is not asked here.
  assert.deepEqual(await assessStewardAction(f.store, f.request(), QUIET), { mode: 'none', refusal: 'failure_breaker_tripped', code: null });
  assert.deepEqual(await pauses(), [{ pr_number: 7, paused_by: 'steward:failure_breaker' }]);
  // The pushes on their way still end as they end.
  first.release(); second.release();
  assert.deepEqual(await Promise.all(inFlight), [{ pushed: true, value: 'pushed' }, { pushed: true, value: 'pushed' }]);
});

// #47: the comment that tells the author of a pause, counted where GitHub would answer. A server on loopback notes every
// write it is asked for, answers each with the comment it posted, and answers what the write exit reads first: the
// repository, the bot, and the pull request the comment goes to.
async function noticeServer(t) {
  const writes = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const path = new URL(req.url, 'http://fixture').pathname;
    if (req.method !== 'GET') writes.push({ method: req.method, path, body: raw ? JSON.parse(raw) : null });
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (path === '/repositories/r') return send({ id: 'r', owner: { id: '10' }, full_name: 'fixture/r', default_branch: 'main' });
    if (path === '/user') return send({ id: 900, login: 'fixture-bot' });
    if (req.method === 'GET' && path === '/repos/fixture/r/issues/7') return send({ number: 7, pull_request: {} });
    if (req.method === 'GET') return send({ message: 'Not Found' }, 404);
    send({ id: 31, html_url: 'https://github.com/fixture/r/pull/7#issuecomment-31' }, 201);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { writes, options: { apiUrl: 'http://127.0.0.1:' + server.address().port } };
}

// The ledger of the reproduction: one push left on its way by a process that stopped, which nothing will ever settle, and
// two pushes that failed after it. No failure pauses the pull request as it is recorded, because a push on its way is not a
// failure then; the three of them are the run once a request arrives.
async function leftoverAndTwoFailures(f) {
  await recordStewardAction(f.store.pg.sql, f.request(), 'unknown', { refusal: 'push_in_flight', write_kind: 'push' });
  for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(pushWithStewardConsent(f.store, f.request(), failing, {}, QUIET), /GitHub did not answer/);
}

// One write reached for: the comment of the breaker, on the pull request, as the one comment the steward may leave on its
// own. The write exit adds its marker line under the comment; that line is the write exit's to test.
function assertBreakerNotice(writes) {
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, 'POST');
  assert.equal(writes[0].path, '/repos/fixture/r/issues/7/comments');
  assert.ok(writes[0].body.body.startsWith(stewardBreakerComment()));
}
const pausedByBreaker = [{ pr_number: 7, paused_by: 'steward:failure_breaker' }];
const ledgerOfTheReproduction = [['unknown', 'push_in_flight'], ['unknown', 'write_error'], ['unknown', 'write_error'], ['denied', 'failure_breaker_tripped']];

test('a request that completes the run of failures as it arrives pauses the pull request and tells its author once, after the pause is on record', async t => {
  const f = await fixture(t);
  await f.steward(true);
  await f.consent(['ci_failure_watch']);
  const sql = f.store.pg.sql, github = await noticeServer(t);
  const pauses = async () => (await sql`SELECT pr_number, paused_by FROM steward_pr_pauses ORDER BY pr_number`).map(row => ({ ...row }));
  await leftoverAndTwoFailures(f);
  assert.deepEqual(await pauses(), []);

  assert.deepEqual(await assessStewardAction(f.store, f.request(), github.options), { mode: 'none', refusal: 'failure_breaker_tripped', code: null });
  assert.deepEqual(await pauses(), pausedByBreaker);
  assert.deepEqual((await f.ledger()).map(row => [row.result, row.reason]), ledgerOfTheReproduction);
  // Exactly one write was asked of GitHub, the comment of the breaker, and it is on the ledger of the write exit as sent.
  assertBreakerNotice(github.writes);
  assert.deepEqual((await sql`SELECT method, state, key FROM github_writes WHERE scope = 'steward:r/7'`).map(row => ({ ...row })),
    [{ method: 'POST', state: 'sent', key: `breaker:${new Date((await sql`SELECT paused_at FROM steward_pr_pauses WHERE pr_number = 7`)[0].paused_at).getTime()}` }]);
});

test('a push whose reservation completes the run of failures is not made, pauses the pull request and tells its author once', async t => {
  const f = await fixture(t);
  await f.steward(true);
  await f.consent(['ci_failure_watch']);
  const sql = f.store.pg.sql, github = await noticeServer(t);
  const pauses = async () => (await sql`SELECT pr_number, paused_by FROM steward_pr_pauses ORDER BY pr_number`).map(row => ({ ...row }));
  await leftoverAndTwoFailures(f);
  assert.deepEqual(await pauses(), []);

  let pushes = 0;
  const push = async () => { pushes++; return 'pushed'; };
  assert.deepEqual(await pushWithStewardConsent(f.store, f.request(), push, {}, github.options),
    { pushed: false, decision: { mode: 'none', refusal: 'failure_breaker_tripped', code: null } });
  assert.equal(pushes, 0);
  assert.deepEqual(await pauses(), pausedByBreaker);
  assert.deepEqual((await f.ledger()).map(row => [row.result, row.reason]), ledgerOfTheReproduction);
  // The reservation paused the pull request under the lock, and the author was told once the transaction had ended. The
  // push never began, so nothing later in this call tells the author a second time: one write reached for, one on record.
  assertBreakerNotice(github.writes);
  assert.deepEqual((await sql`SELECT method, state, key FROM github_writes WHERE scope = 'steward:r/7'`).map(row => ({ ...row })),
    [{ method: 'POST', state: 'sent', key: `breaker:${new Date((await sql`SELECT paused_at FROM steward_pr_pauses WHERE pr_number = 7`)[0].paused_at).getTime()}` }]);
});

test('a write the guard stopped uses up the hour when it is a push and the day whatever it is, and the run of failures steps over it: it is neither a failure nor the action that ends the run', async t => {
  const f = await fixture(t);
  const sql = f.store.pg.sql, request = f.request();
  // The ledger, oldest first: a failed push, then a push the guard stopped.
  await recordStewardAction(sql, request, 'failed', { write_kind: 'push' });
  await recordStewardAction(sql, request, 'stopped', { write_kind: 'push' });
  // The stopped push is neither a second failure nor the end of the run: one failure is still one failure, when a request
  // arrives and when a failure is written.
  assert.deepEqual([await stewardFailuresInARow(sql, request), await stewardFailuresInARow(sql, request, { atRecord: true })], [1, 1]);
  await recordStewardAction(sql, request, 'stopped', { write_kind: 'comment' });
  await recordStewardAction(sql, request, 'failed', { write_kind: 'push' });
  // Two failures with a stopped write between them are two in a row.
  assert.equal(await stewardFailuresInARow(sql, request), 2);
  await recordStewardAction(sql, request, 'pushed', { write_kind: 'push' });
  // A push that went out still ends the run.
  assert.equal(await stewardFailuresInARow(sql, request), 0);
  // The hour counts the push that went out and the push the guard stopped, and neither a failed push nor a comment. The
  // day counts all five writes.
  const budgets = await readStewardBudgets(sql, request);
  assert.deepEqual([budgets.repository_pushes.used, budgets.pull_request_actions.used, budgets.consecutive_failures.used], [2, 5, 0]);
  // A stopped write comes from no refusal and always names what it was.
  await assert.rejects(recordStewardAction(sql, request, 'stopped', { refusal: 'write_error', write_kind: 'push' }), refusal(400, 'invalid_steward_outcome'));
  await assert.rejects(recordStewardAction(sql, request, 'stopped'), refusal(400, 'invalid_steward_outcome'));
});

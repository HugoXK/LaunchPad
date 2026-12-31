import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { TaskError } from '../../../../dist/agent/common.js';
import { assessStewardAction, decideStewardAction, pauseStewardPullRequest, pushWithStewardConsent, resumeStewardPullRequest, stewardBreakerComment, tellStewardAuthorOfPause, revokeStewardAuthorization, saveStewardAuthorization, stewardRefusalText, suggestInsteadOfPush } from '../../../../dist/steward/authorizations.js';
import { readStewardBudgets, refusedByStewardBudgets } from '../../../../dist/steward/limits.js';

// #47: when the steward may not push, it leaves one suggestion comment instead, through the one controlled GitHub write,
// and sends nothing else. The comment never says which gate is missing.

const HEAD = 'a'.repeat(40);

// A repository with the steward switched on, and a GitHub that answers what the write exit asks before a review comment.
async function fixture(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 9)); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,?,'now')", store.secrets.seal({ token: 'fixture-bot-token' }, 'account:a'));
  await seed(store, "INSERT INTO repositories VALUES('r','fixture/r','10','a')");
  await seed(store, "INSERT INTO policies(repository_id,enabled,capability_ceiling,auto_merge_policy,direct_branch_writes,steward_enabled) VALUES('r',1,'merge','allow_all',1,1)");
  const requests = [];
  // What GitHub answers to a write from now on: a status code, or `drop` for a connection that ends before any answer.
  let failure = null;
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const path = new URL(req.url, 'http://fixture').pathname;
    if (req.method !== 'GET') requests.push({ method: req.method, path, body: raw ? JSON.parse(raw) : null });
    const send = (value, status = 200, headers) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(value)); };
    if (path === '/repositories/r') return send({ id: 'r', owner: { id: '10' }, full_name: 'fixture/r', default_branch: 'main' });
    if (path === '/user') return send({ id: 900, login: 'fixture-bot' });
    let match;
    if (req.method === 'GET' && (match = /^\/repos\/fixture\/r\/issues\/(\d+)$/.exec(path))) return send({ number: Number(match[1]), pull_request: {} });
    if (req.method === 'GET' && (match = /^\/repos\/fixture\/r\/pulls\/(\d+)$/.exec(path))) return send({ number: Number(match[1]), node_id: 'PR_' + match[1], html_url: 'https://github.com/fixture/r/pull/' + match[1], state: 'open', user: { id: 501, login: 'author', type: 'User' }, head: { sha: HEAD }, base: { ref: 'main' } });
    if (req.method === 'GET') return send({ message: 'Not Found' }, 404);
    if (failure === 'drop') return req.socket.destroy();
    if (failure) return send({ message: failure.message ?? 'fixture failure' }, failure.status ?? failure, failure.headers);
    send({ id: 31, html_url: 'https://github.com/fixture/r/pull/7#discussion_r31' }, 201);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const apiUrl = 'http://127.0.0.1:' + server.address().port;
  const request = (overrides = {}) => ({ repository_id: 'r', pr_number: 7, github_user_id: '501', capability: 'ci_failure_watch', fork: false, ...overrides });
  const consent = () => saveStewardAuthorization(store.pg.sql, { github_user_id: '501', repository_id: 'r', capabilities: ['ci_failure_watch'], updated_by: 'console-1' });
  const onLine = { replacement: 'const answer = 42;', position: { commit_id: HEAD, path: 'src/a.ts', line: 3 } };
  const suggest = (req, decision, suggestion = onLine) => suggestInsteadOfPush(store, req, decision, suggestion, { apiUrl });
  const ledger = async () => (await store.pg.sql`SELECT pr_number, result, reason FROM steward_actions ORDER BY id`).map(row => ({ ...row }));
  const writes = async () => (await store.pg.sql`SELECT actor, method, path FROM github_writes ORDER BY seq`).map(row => ({ ...row }));
  const changesRepository = request => /\/(contents|git|merges|reviews|merge|update-branch|actions|ref)\/?/.test(request.path);
  return { store, requests, request, consent, onLine, suggest, ledger, writes, changesRepository, apiUrl, fail: mode => { failure = mode; }, recover: () => { failure = null; } };
}

test('a pull request from a fork gets one suggestion comment and nothing else, with every consent in place', async t => {
  const f = await fixture(t);
  await f.consent();
  const request = f.request({ fork: true });
  const decision = await decideStewardAction(f.store, request);
  assert.equal(decision.refusal, 'fork_pull_request');

  assert.deepEqual(await f.suggest(request, decision), { sent: true });

  // One review comment on the line: why nothing was pushed, then the change as a suggestion the person applies.
  assert.deepEqual(f.requests.map(sent => [sent.method, sent.path]), [['POST', '/repos/fixture/r/pulls/7/comments']]);
  const comment = f.requests[0].body;
  assert.deepEqual([comment.path, comment.line, comment.commit_id], ['src/a.ts', 3, HEAD]);
  assert.ok(comment.body.startsWith('The steward does not push to a pull request from a fork, so nothing was changed.\n\n'), comment.body);
  assert.ok(comment.body.includes('```suggestion\nconst answer = 42;\n```'), comment.body);
  assert.ok(comment.body.includes('<!-- dept-bot-finding:steward-'), 'the comment is marked as the bot\'s own');
  // Nothing that could change the repository was asked for.
  assert.equal(f.requests.filter(sent => f.changesRepository(sent)).length, 0);

  // The write is in the GitHub write ledger under the steward's name, and the steward ledger says a suggestion was left.
  assert.deepEqual((await f.writes()).map(write => [Object.keys(JSON.parse(write.actor)), JSON.parse(write.actor).kind, write.method, write.path]),
    [[['kind'], 'steward', 'POST', '/pulls/7/comments']]);
  assert.deepEqual(await f.ledger(), [{ pr_number: 7, result: 'suggested', reason: 'fork_pull_request' }]);
  // The row of a suggestion says that what was written is a comment.
  assert.deepEqual((await f.store.pg.sql`SELECT write_kind FROM steward_actions`).map(row => ({ ...row })), [{ write_kind: 'comment' }]);

  // The same suggestion posted again reaches GitHub once.
  assert.deepEqual(await f.suggest(request, decision), { sent: true });
  assert.equal(f.requests.length, 1);
});

test('a suggestion the write exit answered from the comment it had already sent is on record as a replay and uses up none of the day', async t => {
  const f = await fixture(t);
  await f.consent();
  const request = f.request({ fork: true });
  const decision = await decideStewardAction(f.store, request);
  for (let round = 0; round < 7; round++) assert.deepEqual(await f.suggest(request, decision), { sent: true });
  // One comment reached GitHub. Every request is on record: the first row is the comment, each later one says that the
  // write exit answered it from that comment, so nothing new reached GitHub.
  assert.equal(f.requests.length, 1);
  assert.deepEqual((await f.store.pg.sql`SELECT write_kind, write_replayed FROM steward_actions ORDER BY id`).map(row => ({ ...row })),
    [{ write_kind: 'comment', write_replayed: false }, ...Array.from({ length: 6 }, () => ({ write_kind: 'comment', write_replayed: true }))]);
  // The day of the pull request counts the comment alone, so the repeats leave it as open as they found it.
  assert.equal((await readStewardBudgets(f.store.pg.sql, request)).pull_request_actions.used, 1);
  assert.equal(await refusedByStewardBudgets(f.store.pg.sql, request, { pushing: false }), null);
});

test('with a gate missing the comment is the same for both gates and does not say which one is missing', async t => {
  const f = await fixture(t);
  await f.store.pg.sql`UPDATE policies SET steward_enabled=0 WHERE repository_id='r'`;
  await f.consent();
  const switchedOff = await decideStewardAction(f.store, f.request());
  assert.deepEqual(await f.suggest(f.request(), switchedOff), { sent: true });

  await f.store.pg.sql`UPDATE policies SET steward_enabled=1 WHERE repository_id='r'`;
  const neverConsented = await decideStewardAction(f.store, f.request({ pr_number: 8, github_user_id: '999' }));
  assert.deepEqual(await f.suggest(f.request({ pr_number: 8, github_user_id: '999' }), neverConsented), { sent: true });

  // The ledger keeps the two reasons apart; the person reads one and the same sentence.
  assert.deepEqual([switchedOff.refusal, neverConsented.refusal], ['steward_disabled', 'no_authorization']);
  assert.deepEqual(await f.ledger(), [{ pr_number: 7, result: 'suggested', reason: 'steward_disabled' }, { pr_number: 8, result: 'suggested', reason: 'no_authorization' }]);
  assert.equal(stewardRefusalText(switchedOff), stewardRefusalText(neverConsented));
  assert.equal(f.requests.length, 2);
  for (const [index, sent] of f.requests.entries()) {
    assert.equal(sent.path, `/repos/fixture/r/pulls/${index === 0 ? 7 : 8}/comments`);
    assert.ok(sent.body.body.startsWith('The steward is not authorized to change this pull request, so nothing was changed.'), sent.body.body);
    assert.doesNotMatch(sent.body.body, /fork|consent|switch|steward_enabled/i);
  }
});

test('a comment that cannot be posted reaches nobody and is on record as nothing done', async t => {
  const f = await fixture(t);
  await f.consent();
  // The project's capability ceiling does not allow comments.
  await seed(f.store, "UPDATE policies SET capability_ceiling='read' WHERE repository_id='r'");
  const request = f.request({ fork: true });
  const decision = await decideStewardAction(f.store, request);
  assert.deepEqual(await f.suggest(request, decision), { sent: false, error: 'capability_ceiling' });
  assert.deepEqual(f.requests, []);
  // Like every call, the refused one is in the write ledger, as the steward's. It never reached GitHub.
  assert.deepEqual((await f.writes()).map(write => [JSON.parse(write.actor).kind, write.method, write.path]), [['steward', 'POST', '/pulls/7/comments']]);
  assert.deepEqual(await f.ledger(), [{ pr_number: 7, result: 'denied', reason: 'fork_pull_request' }]);
});

test('a comment the write exit could not confirm is on record as unknown, not as nothing done', async t => {
  const f = await fixture(t);
  await f.consent();
  const request = f.request({ fork: true });
  const decision = await decideStewardAction(f.store, request);
  const states = async () => (await f.store.pg.sql`SELECT state FROM github_writes ORDER BY seq`).map(row => row.state);

  // GitHub's answer could not be read, so the comment may be out. The write exit says so itself, and its mark is what
  // the steward ledger follows.
  f.fail(502);
  assert.deepEqual(await f.suggest(request, decision), { sent: false, error: 'github_response_unknown', unknown: true });
  // Asked again, the write exit looks for the comment on GitHub, does not find it and cannot tell. It sends nothing.
  assert.deepEqual(await f.suggest(request, decision), { sent: false, error: 'github_write_unknown', unknown: true });
  // An answer that timed out is just as unknown. It is asked for on another pull request, so that the run of failures of the
  // first one does not complete here: the steward pauses a pull request on its third failure in a row, which has its own tests.
  f.fail(408);
  const other = { ...f.onLine, replacement: 'const answer = 43;' };
  const another = f.request({ pr_number: 9, fork: true });
  assert.deepEqual(await f.suggest(another, await decideStewardAction(f.store, another), other), { sent: false, error: 'github_http_408', unknown: true });
  f.recover();

  assert.equal(f.requests.length, 2);
  assert.deepEqual((await f.ledger()).map(row => [row.pr_number, row.result, row.reason]),
    [[7, 'unknown', 'fork_pull_request'], [7, 'unknown', 'fork_pull_request'], [9, 'unknown', 'fork_pull_request']]);
  assert.deepEqual([...new Set(await states())], ['unknown']);

  // What the write exit does confirm is still a suggestion, and a refusal it returns before sending anything is still
  // nothing done. Neither carries the mark.
  const fresh = { ...f.onLine, replacement: 'const answer = 44;' };
  assert.deepEqual(await f.suggest(request, decision, fresh), { sent: true });
  await f.store.pg.sql`UPDATE policies SET capability_ceiling='read' WHERE repository_id='r'`;
  const elsewhere = f.request({ pr_number: 8, fork: true });
  assert.deepEqual(await f.suggest(elsewhere, await decideStewardAction(f.store, elsewhere), fresh), { sent: false, error: 'capability_ceiling' });
  assert.deepEqual((await f.ledger()).map(row => [row.pr_number, row.result]), [[7, 'unknown'], [7, 'unknown'], [9, 'unknown'], [7, 'suggested'], [8, 'denied']]);

  // When the write exit raises instead of answering, the comment may be out all the same. The ledger says so with a fixed
  // reason, and the error still reaches the caller.
  await f.store.pg.sql`UPDATE policies SET capability_ceiling='merge' WHERE repository_id='r'`;
  f.fail(422);
  const raised = new TaskError('task_cancelled', 'The caller was stopped.');
  const sent = f.requests.length;
  const last = { ...f.onLine, replacement: 'const answer = 45;' };
  // The guard lets the write exit get as far as sending the comment, and raises when the exit comes back to it.
  const stopped = suggestInsteadOfPush(f.store, request, decision, last, { apiUrl: f.apiUrl, guard: async () => { if (f.requests.length > sent) throw raised; } });
  await assert.rejects(stopped, error => error === raised);
  f.recover();
  assert.deepEqual(await f.ledger().then(rows => rows.at(-1)), { pr_number: 7, result: 'unknown', reason: 'write_error' });
});

test('a suggestion is left only for a refusal, as a reply or on a line, and only with a change to offer', async t => {
  const f = await fixture(t);
  await f.consent();
  const request = f.request();
  const refusal = (status, code) => error => error.status === status && error.code === code;

  // A decision that may push is not turned into a suggestion.
  await assert.rejects(async () => f.suggest(request, await decideStewardAction(f.store, request)), refusal(400, 'steward_decision_not_suggestion'));
  // A paused pull request gets no comment either.
  await pauseStewardPullRequest(f.store.pg.sql, { repository_id: 'r', pr_number: 7, paused_by: 'console-1' });
  await assert.rejects(async () => f.suggest(request, await decideStewardAction(f.store, request)), refusal(400, 'steward_decision_not_suggestion'));
  await f.store.pg.sql`DELETE FROM steward_pr_pauses`;
  assert.deepEqual(f.requests, []);

  // As a reply to the person's own review comment, the suggestion rides on that comment's line.
  const fork = await decideStewardAction(f.store, f.request({ fork: true }));
  assert.deepEqual(await f.suggest(f.request({ fork: true }), fork, { replacement: 'const answer = 42;', position: { in_reply_to: 31 } }), { sent: true });
  // With no change to offer, the comment only says that nothing was changed.
  assert.deepEqual(await f.suggest(f.request({ fork: true, pr_number: 8 }), fork, { position: { in_reply_to: 32 } }), { sent: true });
  assert.deepEqual(f.requests.map(sent => [sent.path, sent.body.in_reply_to, 'commit_id' in sent.body]), [['/repos/fixture/r/pulls/7/comments', 31, false], ['/repos/fixture/r/pulls/8/comments', 32, false]]);
  assert.ok(f.requests[0].body.body.includes('```suggestion\nconst answer = 42;\n```'));
  assert.ok(!f.requests[1].body.body.includes('suggestion'), f.requests[1].body.body);
});

test('a pause added after the decision stops the comment: nothing reaches GitHub and the ledger keeps one row', async t => {
  const f = await fixture(t);
  await f.consent();
  const request = f.request({ fork: true });
  const decision = await decideStewardAction(f.store, request);
  assert.equal(decision.refusal, 'fork_pull_request');
  // The pull request is paused between the decision and the comment.
  await pauseStewardPullRequest(f.store.pg.sql, { repository_id: 'r', pr_number: 7, paused_by: 'console-1' });
  assert.deepEqual(await f.suggest(request, decision), { sent: false, error: 'paused' });
  assert.deepEqual(f.requests, []);
  assert.deepEqual(await f.ledger(), [{ pr_number: 7, result: 'denied', reason: 'paused' }]);
  assert.deepEqual(await f.writes(), []);
});

test('a pull request paused before the decision gets nothing, as before', async t => {
  const f = await fixture(t);
  await f.consent();
  const request = f.request({ fork: true });
  await pauseStewardPullRequest(f.store.pg.sql, { repository_id: 'r', pr_number: 7, paused_by: 'console-1' });
  assert.deepEqual(await assessStewardAction(f.store, request), { mode: 'none', refusal: 'paused', code: null });
  assert.deepEqual(await f.ledger(), [{ pr_number: 7, result: 'denied', reason: 'paused' }]);
  assert.deepEqual(f.requests, []);
});

test('a gate that changed after the decision does not stop the comment, and the ledger names the refusal that stands now', async t => {
  const f = await fixture(t);
  await f.consent();
  const request = f.request({ fork: true });
  const decision = await decideStewardAction(f.store, request);
  // Between the decision and the comment, the person withdraws their consent.
  await revokeStewardAuthorization(f.store.pg.sql, '501', 'r');
  assert.deepEqual(await f.suggest(request, decision), { sent: true });
  assert.deepEqual(await f.ledger(), [{ pr_number: 7, result: 'suggested', reason: 'no_authorization' }]);
});

test('when the gates allow a push by the time the comment goes out, the comment still goes out and keeps its first reason', async t => {
  const f = await fixture(t);
  const request = f.request();
  const decision = await decideStewardAction(f.store, request);
  assert.equal(decision.refusal, 'no_authorization');
  // The person gives their consent between the decision and the comment. This action stays a suggestion; a later round pushes.
  await f.consent();
  assert.deepEqual(await f.suggest(request, decision), { sent: true });
  assert.deepEqual(await f.ledger(), [{ pr_number: 7, result: 'suggested', reason: 'no_authorization' }]);
});

// The ledger row of the last suggestion, with the code the write exit raised, if it raised one of the fixed codes.
const lastRow = async f => ({ ...(await f.store.pg.sql`SELECT result, reason, write_refusal_code, write_kind FROM steward_actions ORDER BY id DESC LIMIT 1`)[0] });

test('a rate limit keeps its code, whether GitHub refused the comment or held the request back before it was sent', async t => {
  const f = await fixture(t);
  await f.consent();
  const request = f.request({ fork: true });
  const decision = await decideStewardAction(f.store, request);
  const kept = { result: 'unknown', reason: 'write_error', write_refusal_code: 'github_rate_limited', write_kind: 'comment' };
  const limited = error => error.code === 'github_rate_limited';
  // GitHub receives the comment and refuses it with a rate limit. The write exit raises the code instead of answering.
  f.fail({ status: 403, headers: { 'retry-after': '60', 'x-ratelimit-remaining': '0' } });
  await assert.rejects(f.suggest(request, decision), limited);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(await lastRow(f), kept);
  // The rate limit GitHub reported is still in force, so the next comment is held back before anything is sent. GitHub
  // receives nothing, and the ledger keeps the code all the same.
  f.recover();
  await assert.rejects(f.suggest(request, decision, { ...f.onLine, replacement: 'const answer = 46;' }), limited);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(await lastRow(f), kept);
});

test('any other error of the write exit leaves no code: the comment may or may not be out', async t => {
  const f = await fixture(t);
  await f.consent();
  const request = f.request({ fork: true });
  const decision = await decideStewardAction(f.store, request);
  const unkept = { result: 'unknown', reason: 'write_error', write_refusal_code: null, write_kind: 'comment' };
  // The write exit cannot record the write it is about to make, and raises before sending anything.
  await f.store.pg.sql`ALTER TABLE github_writes ADD CONSTRAINT fixture_no_writes CHECK (false) NOT VALID`;
  await assert.rejects(f.suggest(request, decision), error => !(error instanceof TaskError));
  assert.deepEqual(f.requests, []);
  assert.deepEqual(await lastRow(f), unkept);
  await f.store.pg.sql`ALTER TABLE github_writes DROP CONSTRAINT fixture_no_writes`;
  // The comment is sent, and the write exit comes back to the caller when GitHub refuses it. The caller is stopped then:
  // the comment went out, so it may be on GitHub, and no code is kept.
  f.fail(422);
  const stopped = new TaskError('task_cancelled', 'The caller was stopped.');
  const sent = f.requests.length;
  const elsewhere = { ...f.onLine, replacement: 'const answer = 46;' };
  await assert.rejects(suggestInsteadOfPush(f.store, request, decision, elsewhere, { apiUrl: f.apiUrl, guard: async () => { if (f.requests.length > sent) throw stopped; } }), error => error === stopped);
  assert.deepEqual(await lastRow(f), unkept);
});

test('a pull request paused by its failures is announced to its author once, and a comment that cannot be posted leaves the pause in place', async t => {
  const f = await fixture(t);
  await f.consent();
  const sql = f.store.pg.sql;
  const failing = async () => { throw new Error('GitHub did not answer'); };
  const toApi = { apiUrl: f.apiUrl };
  const notices = () => f.requests.filter(sent => sent.path === '/repos/fixture/r/issues/7/comments');
  const pauses = async () => (await sql`SELECT pr_number, paused_by FROM steward_pr_pauses ORDER BY pr_number`).map(row => ({ ...row }));
  const fail = () => assert.rejects(pushWithStewardConsent(f.store, f.request(), failing, {}, toApi), /GitHub did not answer/);

  // Two failures in a row pause nothing, and tell nobody.
  for (let attempt = 0; attempt < 2; attempt++) await fail();
  assert.deepEqual(await pauses(), []);
  assert.deepEqual(f.requests, []);
  // The third failure pauses the pull request, and one comment tells the author: the fixed text, sent as the steward, and in
  // the write ledger under the steward's name. Nothing else was asked of GitHub.
  await fail();
  assert.deepEqual(await pauses(), [{ pr_number: 7, paused_by: 'steward:failure_breaker' }]);
  assert.equal(notices().length, 1);
  // The text is the fixed one; the write exit adds its own marker below it, as it does to every write.
  const posted = notices()[0].body.body;
  assert.ok(posted.startsWith(stewardBreakerComment()), posted);
  assert.match(posted.slice(stewardBreakerComment().length), /^\n\n<!-- dept-bot-write:[0-9a-f]{24} -->$/);
  assert.deepEqual((await f.writes()).map(write => [JSON.parse(write.actor).kind, write.method, write.path]), [['steward', 'POST', '/issues/7/comments']]);
  // The pause is what the comment is keyed on. Asked to tell the author again while it stands, the steward is answered with
  // the comment that is already out, and nothing more is posted.
  assert.deepEqual(await tellStewardAuthorOfPause(f.store, f.request(), toApi), { sent: true, replayed: true });
  assert.equal(notices().length, 1);

  // A person resumes the pull request. Three new failures pause it again, and the author is told once more.
  await resumeStewardPullRequest(sql, f.request());
  for (let attempt = 0; attempt < 3; attempt++) await fail();
  assert.equal(notices().length, 2);
  assert.deepEqual(await pauses(), [{ pr_number: 7, paused_by: 'steward:failure_breaker' }]);

  // GitHub refuses the comment. The pause stands all the same, and the push's own error is still the one the caller gets.
  // This is tried on another pull request: the first one has used up the six actions of its day.
  const other = f.request({ pr_number: 8 });
  const noticesTo = number => f.requests.filter(sent => sent.path === `/repos/fixture/r/issues/${number}/comments`);
  f.fail(500);
  for (let attempt = 0; attempt < 3; attempt++) {
    await assert.rejects(pushWithStewardConsent(f.store, other, failing, {}, toApi), /GitHub did not answer/);
  }
  assert.equal(noticesTo(8).length, 1);
  assert.deepEqual(await pauses(), [{ pr_number: 7, paused_by: 'steward:failure_breaker' }, { pr_number: 8, paused_by: 'steward:failure_breaker' }]);
  // While that pause stands the author cannot be told: the comment is not out, and saying so raises nothing.
  const refused = await tellStewardAuthorOfPause(f.store, other, toApi);
  assert.equal(refused.sent, false);
  assert.ok(refused.error);
  assert.deepEqual(await pauses(), [{ pr_number: 7, paused_by: 'steward:failure_breaker' }, { pr_number: 8, paused_by: 'steward:failure_breaker' }]);
  f.recover();
});

test('a suggestion comment that may be out is a failure, and the third one in a row pauses the pull request as it is recorded', async t => {
  const f = await fixture(t);
  await f.consent();
  const request = f.request({ pr_number: 8, fork: true });
  const decision = await decideStewardAction(f.store, request);
  const notices = () => f.requests.filter(sent => sent.path === '/repos/fixture/r/issues/8/comments').length;
  // GitHub's answer cannot be read, so each comment may be out. Each one offers another change, so each one is another write.
  f.fail(502);
  for (const answer of [41, 42]) {
    const suggestion = { ...f.onLine, replacement: `const answer = ${answer};` };
    assert.deepEqual(await f.suggest(request, decision, suggestion), { sent: false, error: 'github_response_unknown', unknown: true });
  }
  assert.equal((await decideStewardAction(f.store, request)).refusal, 'fork_pull_request');
  assert.equal(notices(), 0);
  // The third failure in a row pauses the pull request as it is recorded, and the author is told once.
  const last = { ...f.onLine, replacement: 'const answer = 43;' };
  assert.deepEqual(await f.suggest(request, decision, last), { sent: false, error: 'github_response_unknown', unknown: true });
  assert.equal((await decideStewardAction(f.store, request)).refusal, 'paused');
  assert.equal(notices(), 1);
  assert.deepEqual((await f.ledger()).map(row => [row.result, row.reason]),
    [['unknown', 'fork_pull_request'], ['unknown', 'fork_pull_request'], ['unknown', 'fork_pull_request'], ['denied', 'failure_breaker_tripped']]);
  f.recover();
});

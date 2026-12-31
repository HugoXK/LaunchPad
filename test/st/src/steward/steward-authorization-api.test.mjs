import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { usersChanged } from '../../../../dist/identity/users.js';
import { pushWithStewardConsent } from '../../../../dist/steward/authorizations.js';

// #47: a person's own consent to the steward, through the console API. The consent belongs to the person's GitHub identity,
// is checked before anything is saved, and once withdrawn it stops the next push.

const PATH = '/api/me/steward-authorizations';

test('a person consents under their own GitHub identity, sees and withdraws only their own consent, and a withdrawn consent stops the next push', async t => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '301');
  await repository(admin, acc.id, '302');
  const sql = h.store.pg.sql;
  const stewardSwitch = enabled => sql`UPDATE policies SET steward_enabled=${enabled ? 1 : 0} WHERE repository_id='301'`;
  const signIn = async (username, identity) => {
    const password = testPassword();
    assert.equal((await admin('/api/users', 'POST', { username, password, role: 'project_admin', repository_ids: ['301'] })).status, 201);
    const client = h.client();
    assert.equal((await client('/api/auth/login', 'POST', { username, password })).status, 200);
    if (identity) {
      const principal = (await admin('/api/users')).value.users.find(user => user.username === username);
      await sql`INSERT INTO external_identities (id, principal_id, provider, host, connector, external_tenant, external_actor, display_name, status, verified_at)
        VALUES (${'gh-' + username}, ${principal.id}, 'github', 'github.com', '', '', ${identity}, ${username}, 'active', now())`;
      await usersChanged(h.store);
      await h.store.directory.changed(['users', 'principals', 'external_identities']);
      return { client, principal };
    }
    return { client };
  };

  // Only a signed-in person reaches the consent, and only their own.
  const anonymous = h.client();
  assert.equal((await anonymous(PATH)).status, 401);
  assert.equal((await anonymous(PATH, 'POST', { repository_id: '301', capabilities: ['ci_failure_watch'] })).status, 401);
  assert.equal((await anonymous(`${PATH}/301`, 'DELETE', {})).status, 401);

  // A console account without a GitHub identity has nothing to consent with: a consent is read by the numeric id that
  // the author of a pull request carries.
  const withoutIdentity = await signIn('steward-noidentity');
  assert.deepEqual((await withoutIdentity.client(PATH)).value, { authorizations: [] });
  const refusedIdentity = await withoutIdentity.client(PATH, 'POST', { repository_id: '301', capabilities: ['ci_failure_watch'] });
  assert.deepEqual([refusedIdentity.status, refusedIdentity.value.error], [409, 'github_identity_required']);
  assert.deepEqual((await withoutIdentity.client(`${PATH}/301`, 'DELETE', {})).value, { repository_id: '301', revoked: false });

  // The author signs in with GitHub and consents to two of the three capabilities on one repository.
  const author = await signIn('steward-author', '60601');
  const saved = await author.client(PATH, 'POST', { repository_id: '301', capabilities: ['ci_failure_watch', 'simple_review_fix'] });
  assert.equal(saved.status, 200);
  assert.deepEqual({ ...saved.value.authorization, updated_at: 'set' }, {
    repository_id: '301', ci_failure_watch: true, conflict_sync: false, simple_review_fix: true, updated_by: author.principal.id, updated_at: 'set',
  });
  assert.deepEqual((await author.client(PATH)).value.authorizations.map(row => row.repository_id), ['301']);

  // A malformed request changes nothing.
  for (const [body, status, error] of [
    [{ repository_id: '301', capabilities: ['approve'] }, 400, 'invalid_capabilities'],
    [{ repository_id: '301', capabilities: [] }, 400, 'invalid_capabilities'],
    [{ repository_id: '301' }, 400, 'invalid_capabilities'],
    [{ repository_id: '', capabilities: ['ci_failure_watch'] }, 400, 'invalid_repository_id'],
    [{ repository_id: '999', capabilities: ['ci_failure_watch'] }, 404, 'repository_not_found'],
    [{ repository_id: '301', capabilities: ['ci_failure_watch'], other: 1 }, 400, 'unknown_field'],
  ]) {
    const refused = await author.client(PATH, 'POST', body);
    assert.deepEqual([refused.status, refused.value.error], [status, error], JSON.stringify(body));
  }
  assert.equal((await author.client(PATH, 'PUT', {})).status, 405);
  assert.deepEqual((await author.client(PATH)).value.authorizations.map(row => [row.repository_id, row.simple_review_fix]), [['301', true]]);

  // With the consent in place the project's switch still decides. On, the steward may push this person's pull request for
  // the capability consented to, and for nothing else.
  const request = { repository_id: '301', pr_number: 7, github_user_id: '60601', capability: 'ci_failure_watch', fork: false };
  let pushes = 0;
  const push = async () => { pushes++; };
  assert.equal((await pushWithStewardConsent(h.store, request, push)).pushed, false);
  await stewardSwitch(true);
  assert.equal((await pushWithStewardConsent(h.store, request, push)).pushed, true);
  assert.equal((await pushWithStewardConsent(h.store, { ...request, capability: 'conflict_sync' }, push)).pushed, false);
  assert.equal((await pushWithStewardConsent(h.store, { ...request, github_user_id: '60602' }, push)).pushed, false);
  assert.equal(pushes, 1);

  // Another person sees none of this consent and cannot withdraw it.
  const other = await signIn('steward-other', '60602');
  assert.deepEqual((await other.client(PATH)).value, { authorizations: [] });
  assert.deepEqual((await other.client(`${PATH}/301`, 'DELETE', {})).value, { repository_id: '301', revoked: false });
  assert.equal((await pushWithStewardConsent(h.store, request, push)).pushed, true);

  // Withdrawn, the consent stops the next push before it is attempted. Withdrawing again has nothing left to withdraw.
  assert.deepEqual((await author.client(`${PATH}/301`, 'DELETE', {})).value, { repository_id: '301', revoked: true });
  assert.deepEqual((await author.client(`${PATH}/301`, 'DELETE', {})).value, { repository_id: '301', revoked: false });
  assert.deepEqual((await author.client(PATH)).value, { authorizations: [] });
  assert.equal((await pushWithStewardConsent(h.store, request, push)).pushed, false);
  assert.equal(pushes, 2);

  // Consenting again sets exactly what is named: the capabilities left out are withdrawn.
  const again = await author.client(PATH, 'POST', { repository_id: '301', capabilities: ['conflict_sync'] });
  assert.deepEqual([again.value.authorization.ci_failure_watch, again.value.authorization.conflict_sync, again.value.authorization.simple_review_fix], [false, true, false]);
  assert.equal((await pushWithStewardConsent(h.store, request, push)).pushed, false);
  assert.equal((await pushWithStewardConsent(h.store, { ...request, capability: 'conflict_sync' }, push)).pushed, true);

  // The stops are on the steward ledger with their reasons, and every push that was made is on it as well. Every change to
  // the consent is in the audit under the person who made it.
  assert.deepEqual((await sql`SELECT result, reason FROM steward_actions ORDER BY id`).map(row => [row.result, row.reason]),
    [['denied', 'steward_disabled'], ['pushed', null], ['denied', 'no_authorization'], ['denied', 'no_authorization'], ['pushed', null],
      ['denied', 'no_authorization'], ['denied', 'no_authorization'], ['pushed', null]]);
  await h.store.auditWritten();
  assert.deepEqual((await sql`SELECT user_id, action FROM audit WHERE action LIKE 'steward_authorization.%' ORDER BY created_at, id`).map(row => [row.user_id, row.action]),
    [[author.principal.id, 'steward_authorization.save'], [author.principal.id, 'steward_authorization.revoke'], [author.principal.id, 'steward_authorization.save']]);
});

// A console account with one GitHub identity, signed in with its password, on a repository where the steward is switched on.
async function consenter(h, admin, username, githubUserId) {
  const sql = h.store.pg.sql;
  const password = testPassword();
  assert.equal((await admin('/api/users', 'POST', { username, password, role: 'project_admin', repository_ids: ['301'] })).status, 201);
  const client = h.client();
  assert.equal((await client('/api/auth/login', 'POST', { username, password })).status, 200);
  const principal = (await admin('/api/users')).value.users.find(user => user.username === username);
  const identity = `gh-${username}`;
  await sql`INSERT INTO external_identities (id, principal_id, provider, host, connector, external_tenant, external_actor, display_name, status, verified_at)
    VALUES (${identity}, ${principal.id}, 'github', 'github.com', '', '', ${githubUserId}, ${username}, 'active', now())`;
  const identityNow = async status => {
    if (status) await sql`UPDATE external_identities SET status = ${status} WHERE id = ${identity}`;
    await usersChanged(h.store);
    await h.store.directory.changed(['users', 'principals', 'external_identities']);
  };
  await identityNow();
  return {
    client, principal, identity, identityNow,
    consent: { repository_id: '301', capabilities: ['ci_failure_watch'] },
    request: { repository_id: '301', pr_number: 7, github_user_id: githubUserId, capability: 'ci_failure_watch', fork: false },
    consents: async () => (await sql`SELECT repository_id FROM steward_authorizations ORDER BY repository_id`).map(row => row.repository_id),
  };
}

// Counts the pushes the steward is allowed on the person's pull request.
function pushCounter(h, request) {
  let pushes = 0;
  const push = async () => { pushes++; };
  return {
    push, count: () => pushes,
    refused: async () => {
      const before = pushes;
      assert.equal((await pushWithStewardConsent(h.store, request, push)).pushed, false);
      assert.equal(pushes, before);
    },
  };
}

test('a consent stays visible and withdrawable while its GitHub identity awaits verification, and ends when the identity is unbound', async t => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '301');
  await h.store.pg.sql`UPDATE policies SET steward_enabled=1 WHERE repository_id='301'`;
  const person = await consenter(h, admin, 'steward-author', '60601');
  const steward = pushCounter(h, person.request);

  // A repository id that is not a valid path segment is a bad request, and it changes nothing.
  for (const member of ['%ZZ', '%00']) {
    const bad = await person.client(`${PATH}/${member}`, 'DELETE', {});
    assert.deepEqual([bad.status, bad.value.error], [400, 'invalid_repository_id'], member);
  }

  // Given while the identity is active, the consent lets the steward push.
  assert.equal((await person.client(PATH, 'POST', person.consent)).status, 200);
  assert.equal((await pushWithStewardConsent(h.store, person.request, steward.push)).pushed, true);

  // GitHub could not be asked about the identity, so it awaits verification. The consent is still in force: the person
  // still sees it and can withdraw it, and cannot give one meanwhile.
  await person.identityNow('pending_verification');
  assert.deepEqual((await person.client(PATH)).value.authorizations.map(row => row.repository_id), ['301']);
  const notGiven = await person.client(PATH, 'POST', { repository_id: '301', capabilities: ['conflict_sync'] });
  assert.deepEqual([notGiven.status, notGiven.value.error], [409, 'github_identity_required']);
  assert.equal((await pushWithStewardConsent(h.store, person.request, steward.push)).pushed, true);
  assert.deepEqual((await person.client(`${PATH}/301`, 'DELETE', {})).value, { repository_id: '301', revoked: true });
  assert.deepEqual(await person.consents(), []);
  await steward.refused();

  // Given again once the identity is active, the consent ends with the identity. Unbinding the identity deletes the
  // consent, because the account cannot withdraw it afterwards, and the steward no longer pushes on it.
  await person.identityNow('active');
  assert.equal((await person.client(PATH, 'POST', person.consent)).status, 200);
  assert.deepEqual((await person.client(`/api/identity/bindings/${person.identity}`, 'DELETE', {})).value, { ok: true });
  assert.deepEqual(await person.consents(), []);
  assert.deepEqual((await person.client(PATH)).value, { authorizations: [] });
  assert.deepEqual((await person.client(`${PATH}/301`, 'DELETE', {})).value, { repository_id: '301', revoked: false });
  await steward.refused();
  assert.equal(steward.count(), 2);
});

test('deleting the account deletes its consent with it, and the steward no longer pushes on it', async t => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '301');
  await h.store.pg.sql`UPDATE policies SET steward_enabled=1 WHERE repository_id='301'`;
  const person = await consenter(h, admin, 'steward-deleted', '60602');
  const steward = pushCounter(h, person.request);
  assert.equal((await person.client(PATH, 'POST', person.consent)).status, 200);
  assert.equal((await pushWithStewardConsent(h.store, person.request, steward.push)).pushed, true);

  // The account that could withdraw the consent is gone, so the consent must not outlive it.
  const deleted = await admin(`/api/users/${person.principal.id}`, 'DELETE', { confirm: true });
  assert.deepEqual([deleted.status, deleted.value.deleted], [200, true]);
  assert.deepEqual(await person.consents(), []);
  await steward.refused();
  assert.equal(steward.count(), 1);
});

test('deleting an account leaves the consent given under a GitHub identity it had unbound earlier, which another account holds now', async t => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '301');
  await h.store.pg.sql`UPDATE policies SET steward_enabled=1 WHERE repository_id='301'`;
  const sql = h.store.pg.sql;

  // Account A unbinds its GitHub identity. The identity row stays as history, marked revoked, and the consent given
  // under it ended with the unbinding.
  const former = await consenter(h, admin, 'steward-former', '60703');
  assert.equal((await former.client(PATH, 'POST', former.consent)).status, 200);
  assert.deepEqual((await former.client(`/api/identity/bindings/${former.identity}`, 'DELETE', {})).value, { ok: true });
  assert.deepEqual(await former.consents(), []);
  assert.equal((await sql`SELECT status FROM external_identities WHERE id = ${former.identity}`)[0].status, 'revoked');

  // The same GitHub user is bound to account B, which consents on its own behalf.
  const holder = await consenter(h, admin, 'steward-rebound', '60703');
  const steward = pushCounter(h, holder.request);
  assert.equal((await holder.client(PATH, 'POST', holder.consent)).status, 200);
  assert.equal((await pushWithStewardConsent(h.store, holder.request, steward.push)).pushed, true);

  // Deleting A ends only what A could still withdraw. It holds nothing under that GitHub user any more, so B's consent
  // stays: as a row, in B's own view, and in force for the steward's next push.
  const deleted = await admin(`/api/users/${former.principal.id}`, 'DELETE', { confirm: true });
  assert.deepEqual([deleted.status, deleted.value.deleted], [200, true]);
  assert.deepEqual(await holder.consents(), ['301']);
  assert.deepEqual((await holder.client(PATH)).value.authorizations.map(row => row.repository_id), ['301']);
  assert.equal((await pushWithStewardConsent(h.store, holder.request, steward.push)).pushed, true);
  assert.equal(steward.count(), 2);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';

const risk = (overrides = {}) => ({
  id: 'medium',
  name: 'Medium change',
  description: 'Meaningful behavior change with unit tests.',
  required_approvals: 1,
  required_signals: ['ci_green'],
  auto_enqueue_when_green: true,
  ...overrides,
});

test('approval policy APIs: versioned storage, rollback, validation, evaluation, permissions and cross-project isolation', async (t) => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '201');
  await repository(admin, acc.id, '202');

  // Anonymous callers are rejected.
  assert.equal((await h.client()('/api/repositories/201/approval-policy')).status, 401);
  assert.equal((await h.client()('/api/repositories/201/approval-policy/evaluate', 'POST', {})).status, 401);

  // A project without any saved revision uses the safe shadow default and reports no revision.
  const initial = await admin('/api/repositories/201/approval-policy');
  assert.equal(initial.status, 200);
  assert.equal(initial.value.source, 'default');
  assert.equal(initial.value.active_revision, 0);
  assert.equal(initial.value.policy.mode, 'shadow');
  assert.deepEqual(initial.value.policy.risk_types, []);
  assert.ok(initial.value.definitions_version);
  assert.deepEqual((await admin('/api/repositories/201/approval-policy/revisions')).value.revisions, []);

  // Evaluating the default policy fails closed: classifier error and no risk type both require one human maintainer.
  const defaultEval = await admin('/api/repositories/201/approval-policy/evaluate', 'POST', {
    files: ['src/a.ts'],
    matched_risk_type_ids: [],
    approvals: [],
  });
  assert.equal(defaultEval.status, 201);
  assert.equal(defaultEval.value.shadow, true);
  assert.equal(defaultEval.value.fallback_used, true);
  assert.equal(defaultEval.value.required_approvals, 1);
  assert.equal(defaultEval.value.approval_satisfied, false);
  assert.equal(defaultEval.value.block_merge, false, 'shadow mode never blocks');
  assert.equal(defaultEval.value.auto_enqueue_allowed, false);

  // A project admin of 201 may write its own policy; another project's admin may not read or write it.
  const pAdminPassword = testPassword();
  assert.equal((await admin('/api/users', 'POST', {
    username: 'appr201admin', password: pAdminPassword, role: 'project_admin', repository_ids: ['201'],
  })).status, 201);
  const pAdmin = h.client();
  assert.equal((await pAdmin('/api/auth/login', 'POST', { username: 'appr201admin', password: pAdminPassword })).status, 200);
  const outsiderPassword = testPassword();
  assert.equal((await admin('/api/users', 'POST', {
    username: 'appr202admin', password: outsiderPassword, role: 'project_admin', repository_ids: ['202'],
  })).status, 201);
  const outsider = h.client();
  assert.equal((await outsider('/api/auth/login', 'POST', { username: 'appr202admin', password: outsiderPassword })).status, 200);

  assert.equal((await pAdmin('/api/repositories/201/approval-policy')).status, 200);
  for (const [method, path, body] of [
    ['GET', '/api/repositories/202/approval-policy'],
    ['GET', '/api/repositories/202/approval-policy/revisions'],
    ['GET', '/api/repositories/202/approval-policy/revisions/1'],
    ['PUT', '/api/repositories/202/approval-policy', { document: { mode: 'shadow', risk_types: [] } }],
    ['POST', '/api/repositories/202/approval-policy/rollback', { revision: 1 }],
    ['POST', '/api/repositories/202/approval-policy/evaluate', {}],
  ]) {
    assert.equal((await pAdmin(path, method, body)).status, 403, `expected 403 for ${method} ${path}`);
  }
  assert.equal((await outsider('/api/repositories/201/approval-policy')).status, 403);
  assert.equal((await outsider('/api/repositories/201/approval-policy', 'PUT', {
    document: { mode: 'shadow', risk_types: [] },
  })).status, 403);
  assert.equal((await outsider('/api/repositories/201/approval-policy/evaluate', 'POST', {})).status, 403);

  // Validation rejects invalid documents and malformed input without moving the active revision.
  const badDoc = await pAdmin('/api/repositories/201/approval-policy', 'PUT', {
    document: { mode: 'shadow', risk_types: [{ id: 'platform:workflow_change', name: 'x', description: 'x', required_approvals: 1 }] },
  });
  assert.equal(badDoc.status, 400);
  assert.equal(badDoc.value.error, 'approval_policy_invalid');
  assert.ok(Array.isArray(badDoc.value.detail?.errors));
  assert.equal((await pAdmin('/api/repositories/201/approval-policy', 'PUT', {})).value.error, 'approval_policy_invalid');
  assert.equal((await pAdmin('/api/repositories/201/approval-policy', 'PUT', {
    document: { mode: 'shadow', risk_types: [] }, surprise: true,
  })).status, 400);
  assert.equal((await pAdmin('/api/repositories/201/approval-policy/evaluate', 'POST', {
    approvals: [{ kind: 'robot' }],
  })).status, 400);
  assert.equal((await pAdmin('/api/repositories/201/approval-policy/evaluate', 'POST', {
    files: 'not-an-array',
  })).status, 400);
  assert.equal((await pAdmin('/api/repositories/201/approval-policy')).value.active_revision, 0);

  // Revision 1: a shadow policy with one risk type.
  const shadowPolicy = {
    background: 'Test project',
    risk_types: [risk({ id: 'low', required_approvals: 0, auto_enqueue_when_green: false })],
    invariants: [{ id: 'no_secret_in_logs', description: 'Never log credentials.' }],
    human_decision_triggers: ['Schema migration'],
  };
  const saved1 = await pAdmin('/api/repositories/201/approval-policy', 'PUT', {
    document: shadowPolicy, change_note: 'initial policy',
  });
  assert.equal(saved1.status, 200);
  assert.equal(saved1.value.source, 'stored');
  assert.equal(saved1.value.active_revision, 1);
  assert.equal(saved1.value.policy.risk_types[0].id, 'low');
  assert.equal(saved1.value.policy.risk_types[0].auto_enqueue_when_green, false);
  assert.equal(saved1.value.policy.human_decision_triggers[0], 'Schema migration');

  // Revision 2: enforced policy; storage uses the newly saved revision for evaluation.
  const enforcedPolicy = {
    mode: 'enforced',
    background: 'Test project',
    risk_types: [risk()],
    invariants: [],
    human_decision_triggers: [],
  };
  const saved2 = await pAdmin('/api/repositories/201/approval-policy', 'PUT', {
    document: enforcedPolicy, change_note: 'enable enforcement',
  });
  assert.equal(saved2.status, 200);
  assert.equal(saved2.value.active_revision, 2);
  assert.equal(saved2.value.policy.mode, 'enforced');

  const revisions = await pAdmin('/api/repositories/201/approval-policy/revisions');
  assert.equal(revisions.status, 200);
  assert.equal(revisions.value.active_revision, 2);
  assert.deepEqual(revisions.value.revisions.map(r => [r.revision, r.active, r.mode, r.change_note]), [
    [2, true, 'enforced', 'enable enforcement'],
    [1, false, 'shadow', 'initial policy'],
  ]);
  assert.ok(revisions.value.revisions.every(r => typeof r.actor_id === 'string' && r.actor_id.length > 0));
  const firstRevision = await pAdmin('/api/repositories/201/approval-policy/revisions/1');
  assert.equal(firstRevision.status, 200);
  assert.equal(firstRevision.value.document.mode, 'shadow');
  assert.equal(firstRevision.value.document.risk_types[0].id, 'low');
  assert.equal((await pAdmin('/api/repositories/201/approval-policy/revisions/99')).status, 404);

  // Evaluation uses the stored enforced policy: approval blocks merge, a human maintainer approval allows merge,
  // all required signals permit auto-enqueue, and the deterministic floor always forbids auto-enqueue.
  const blocked = await pAdmin('/api/repositories/201/approval-policy/evaluate', 'POST', {
    files: ['src/a.ts'], matched_risk_type_ids: ['medium'], signals: ['ci_green'],
  });
  assert.equal(blocked.status, 201);
  assert.equal(blocked.value.mode, 'enforced');
  assert.equal(blocked.value.active_revision, 2);
  assert.equal(blocked.value.required_approvals, 1);
  assert.equal(blocked.value.approval_satisfied, false);
  assert.equal(blocked.value.block_merge, true);
  assert.equal(blocked.value.auto_enqueue_allowed, false);

  const approved = await pAdmin('/api/repositories/201/approval-policy/evaluate', 'POST', {
    files: ['src/a.ts'], matched_risk_type_ids: ['medium'], signals: ['ci_green'],
    author: 'alice', approvals: [{ kind: 'human', login: 'bob', is_maintainer: true }],
  });
  assert.equal(approved.status, 201);
  assert.equal(approved.value.approval_satisfied, true);
  assert.equal(approved.value.block_merge, false);
  assert.equal(approved.value.auto_enqueue_allowed, true);
  assert.equal(approved.value.would_auto_enqueue, true);

  const floor = await pAdmin('/api/repositories/201/approval-policy/evaluate', 'POST', {
    files: ['.github/workflows/ci.yml'], matched_risk_type_ids: ['medium'], signals: ['ci_green'],
    approvals: [
      { kind: 'human', login: 'bob', is_maintainer: true },
      { kind: 'ai', login: 'launchpad-ai' },
    ],
  });
  assert.equal(floor.status, 201);
  assert.equal(floor.value.floor_triggered, true);
  assert.equal(floor.value.classifier_error, false);
  assert.ok(floor.value.floor_hits.some(hit => hit.risk_type_id === 'platform:workflow_change'));
  assert.equal(floor.value.required_approvals, 1);
  assert.equal(floor.value.approval_satisfied, true);
  assert.equal(floor.value.block_merge, false);
  assert.equal(floor.value.auto_enqueue_allowed, false, 'protected workflow files can never auto-enqueue');
  assert.equal(floor.value.ai_approval_allowed, false);
  assert.ok(floor.value.ignored_approvals.some(a => a.reason === 'ai_approval_not_allowed'));

  const classifierError = await pAdmin('/api/repositories/201/approval-policy/evaluate', 'POST', {
    matched_risk_type_ids: ['medium'], classifier_error: true, signals: ['ci_green'],
    approvals: [{ kind: 'human', login: 'bob', is_maintainer: true }],
  });
  assert.equal(classifierError.value.classifier_error, true);
  assert.equal(classifierError.value.floor_triggered, true);
  assert.equal(classifierError.value.auto_enqueue_allowed, false);

  // Rollback appends a new revision carrying revision 1's document; history stays intact and traceable.
  const rollbackMissing = await pAdmin('/api/repositories/201/approval-policy/rollback', 'POST', { revision: 99 });
  assert.equal(rollbackMissing.status, 404);
  assert.equal(rollbackMissing.value.error, 'approval_policy_revision_not_found');
  assert.equal((await pAdmin('/api/repositories/201/approval-policy/rollback', 'POST', { revision: 0 })).status, 400);

  const rolled = await pAdmin('/api/repositories/201/approval-policy/rollback', 'POST', { revision: 1, change_note: 'restore shadow' });
  assert.equal(rolled.status, 201);
  assert.equal(rolled.value.active_revision, 3);
  assert.equal(rolled.value.rolled_back_from, 1);
  assert.equal(rolled.value.policy.mode, 'shadow');
  assert.equal(rolled.value.policy.risk_types[0].id, 'low');
  assert.equal(rolled.value.policy.risk_types[0].auto_enqueue_when_green, false);
  const afterRollback = await pAdmin('/api/repositories/201/approval-policy/revisions');
  assert.deepEqual(afterRollback.value.revisions.map(r => [r.revision, r.active, r.change_note]), [
    [3, true, 'restore shadow'],
    [2, false, 'enable enforcement'],
    [1, false, 'initial policy'],
  ]);

  // Unsupported methods and routes fail cleanly; mutations require the CSRF token.
  assert.equal((await pAdmin('/api/repositories/201/approval-policy', 'PATCH', {})).status, 405);
  assert.equal((await pAdmin('/api/repositories/201/approval-policy/unknown', 'GET')).status, 404);
  const noCsrf = await fetch(h.admin + '/api/repositories/201/approval-policy', {
    method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: pAdmin.cookie() },
    body: JSON.stringify({ document: shadowPolicy }),
  });
  assert.equal(noCsrf.status, 403);
});

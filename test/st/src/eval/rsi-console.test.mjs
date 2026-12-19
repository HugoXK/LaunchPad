import test from 'node:test';
import assert from 'node:assert/strict';
import { oldSql } from '../../../../dist/db/old-sql.js';
import {
  createDraftCandidate,
  pairingFixture,
  seedBank,
} from '../../../fixtures/skill-candidate-eval-fixture.mjs';
import { knowledgeActor } from '../../../fixtures/knowledge-fixture.mjs';
import { rsiConsoleApi } from '../../../../dist/eval/rsi-console.js';
import { replayApi } from '../../../../dist/eval/replay/api.js';
import { skillPromotionApi } from '../../../../dist/roles/skill-promotion.js';

/**
 * HTTP-surface tests for the project-level RSI console pilot (#48 S4), driven in-process
 * through rsiConsoleApi exactly as src/server.ts dispatches it:
 *  - the opt-in lives in the existing settings table under a per-repository key, defaults to
 *    off, is super-admin-only and every write is audited;
 *  - GET is readable by super admins and project administrators only (ordinary members 403,
 *    cross-project 403/404), and returns only non-sensitive promotion/rollback summaries plus
 *    audit rows — never proposal content, replay reports, pairing per-task outcomes or model
 *    output;
 *  - the existing replay and promotion APIs stay super-admin-only for project administrators.
 */
const superUser = { id: 'admin-1', username: 'admin', role: 'super_admin', csrf: 'csrf', repositories: ['101'] };

async function contextActor(fx, principal, repo, capabilities) {
  const context = await knowledgeActor(fx.store, principal, repo, capabilities);
  return { id: context.principal_id, username: principal, role: 'project_admin', csrf: 'csrf', repositories: [repo], context };
}

async function rsiFixture(t) {
  const fx = await pairingFixture(t, { switches: 'both' });
  await fx.store.settings.set('eval.skill_promotion', true, 'admin');
  const projectAdmin = await contextActor(fx, 'pm-admin', '101', ['tasks.read', 'config.write']);
  const member = await contextActor(fx, 'plain-member', '101', ['tasks.read', 'tasks.write']);
  const crossGrant = await contextActor(fx, 'cross-member', '101', ['tasks.read', 'config.write']);
  const crossProject = { ...crossGrant, repositories: ['102'] };
  fx.rsi = async (method, path, input = {}, actor = superUser) =>
    rsiConsoleApi(fx.store, actor, method, new URL('http://control-plane.test' + path), input);
  fx.callPromotion = async (method, path, input = {}, actor = superUser) =>
    skillPromotionApi(fx.store, actor, method, new URL('http://control-plane.test' + path), input);
  return { ...fx, projectAdmin, member, crossProject };
}

async function rsiError(fx, method, path, input, actor) {
  try {
    await fx.rsi(method, path, input, actor);
  } catch (error) {
    return error;
  }
  throw new Error(`${method} ${path} was expected to be rejected but succeeded`);
}

async function seedPassingPromotion(fx) {
  const { set } = await seedBank(fx);
  // One additional validation task the baseline fails and the candidate passes: the validation
  // split then carries a strictly greater candidate score, so the hardcoded gate promotes.
  await fx.callEvalApi('POST', `/api/eval/sets/${set.id}/tasks`, {
    split: 'validation', title: 'Run the promotion drill', prompt: 'Run the promotion drill to the letter',
    expected: { verdict: 'complete', checks: [{ id: 'ack', kind: 'contains', value: 'ACK', weight: 2 }] },
  });
  fx.upstream.state.handler = (record, res) => {
    const prompt = record.body?.messages?.[0]?.content ?? '';
    if (prompt.includes('Run the promotion drill')) {
      if (prompt.includes('Seeded v1.')) return fx.upstream.answer(res, 200, fx.upstream.bodyFor(record.url, 'nothing useful here', { input: 90, output: 15, cached: 0 }));
      return fx.upstream.answer(res, 200, fx.upstream.bodyFor(record.url, 'ACK IMPROVED runbook', { input: 120, output: 25, cached: 10 }));
    }
    if (prompt.includes('Seeded v1.')) return fx.upstream.answer(res, 200, fx.upstream.bodyFor(record.url, 'ACK standard runbook', { input: 100, output: 20, cached: 10 }));
    if (prompt.includes('Proposed v2.')) return fx.upstream.answer(res, 200, fx.upstream.bodyFor(record.url, 'ACK IMPROVED runbook', { input: 120, output: 25, cached: 10 }));
    fx.upstream.answer(res, 500, { error: { message: 'unrouted prompt' } });
  };
  const candidate = await createDraftCandidate(fx);
  const pairing = await fx.callApi('POST', `/api/repositories/101/skills/${encodeURIComponent(fx.skillId)}/candidates/${candidate.id}/evaluate`, { set_id: set.id, model_id: 'model-1' });
  return { candidate, pairing };
}

test('opt-in defaults off, is super-admin-only and audited, and keeps project admins read-only', async t => {
  const fx = await rsiFixture(t);
  const base = '/api/repositories/101/rsi-console';
  assert.equal(fx.store.settings.get('rsi_console.opt_in:101'), undefined);
  const view = await fx.rsi('GET', base, {}, fx.projectAdmin);
  assert.equal(view.opt_in.enabled, false);
  assert.deepEqual(view.history, []);
  assert.deepEqual(view.audit, []);
  assert.equal(view.repository_id, '101');

  // Ordinary members and cross-project callers cannot read the summary, even while opted out.
  const member = await rsiError(fx, 'GET', base, {}, fx.member);
  assert.equal(member.status, 403);
  const cross = await rsiError(fx, 'GET', '/api/repositories/102/rsi-console', {}, fx.member);
  assert.equal(cross.status, 403);
  const crossAdmin = await rsiError(fx, 'GET', '/api/repositories/102/rsi-console', {}, fx.crossProject);
  assert.equal(crossAdmin.status, 403);
  const missing = await rsiError(fx, 'GET', '/api/repositories/999/rsi-console', {}, fx.superUser);
  assert.equal(missing.status, 404);

  // Only a super administrator can toggle the opt-in; input discipline is strict.
  const denied = await rsiError(fx, 'POST', `${base}/opt-in`, { enabled: true }, fx.projectAdmin);
  assert.equal(denied.status, 403);
  assert.equal(denied.code, 'super_admin_required');
  const unknown = await rsiError(fx, 'POST', `${base}/opt-in`, { enabled: true, extra: 1 }, fx.superUser);
  assert.equal(unknown.code, 'unknown_field');
  const typed = await rsiError(fx, 'POST', `${base}/opt-in`, { enabled: 'yes' }, fx.superUser);
  assert.equal(typed.status, 400);
  assert.equal(typed.code, 'invalid_rsi_opt_in');
  const wrongVerb = await rsiError(fx, 'GET', `${base}/opt-in`, {}, fx.superUser);
  assert.equal(wrongVerb.code, 'method_not_allowed');

  const enabled = await fx.rsi('POST', `${base}/opt-in`, { enabled: true }, fx.superUser);
  assert.equal(enabled.opt_in.enabled, true);
  assert.equal(enabled.opt_in.updated_by, 'admin-1');
  assert.match(enabled.opt_in.updated_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(fx.store.settings.get('rsi_console.opt_in:101'), enabled.opt_in);
  await fx.store.auditWritten();
  const audit = await oldSql(fx.store.pg).all("SELECT user_id, action, resource_id, repository_id, created_at FROM audit WHERE action='rsi_console.opt_in'");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].user_id, 'admin-1');
  assert.equal(audit[0].repository_id, '101');
  assert.equal(audit[0].resource_id, 'rsi_console.opt_in:101');
  assert.match(audit[0].created_at, /^\d{4}-\d{2}-\d{2}T/);

  // A project admin still cannot flip the switch; the project sees the enabled state on read.
  const deniedAgain = await rsiError(fx, 'POST', `${base}/opt-in`, { enabled: false }, fx.projectAdmin);
  assert.equal(deniedAgain.status, 403);
  const afterEnable = await fx.rsi('GET', base, {}, fx.projectAdmin);
  assert.equal(afterEnable.opt_in.enabled, true);

  // The replay and promotion APIs remain super-admin-only for project administrators.
  for (const [method, path, input] of [
    ['GET', '/api/eval/replay-runs?repository_id=101', {}],
    ['POST', '/api/eval/replay-runs', { set_id: 'set-1' }],
  ]) {
    await assert.rejects(
      () => replayApi(fx.store, fx.projectAdmin, method, new URL('http://control-plane.test' + path), input),
      error => error.status === 403 && error.code === 'super_admin_required',
    );
  }
  for (const [method, path, input] of [
    ['GET', `/api/repositories/101/skills/${encodeURIComponent(fx.skillId)}/candidates/any/promotion-gate?eval_id=eval-1`, {}],
    ['POST', `/api/repositories/101/skills/${encodeURIComponent(fx.skillId)}/candidates/any/promote`, { eval_id: 'eval-1' }],
  ]) {
    await assert.rejects(
      () => fx.callPromotion(method, path, input, fx.projectAdmin),
      error => error.status === 403 && error.code === 'super_admin_required',
    );
  }

  // Opting out is audited too and hides the summary again.
  const disabled = await fx.rsi('POST', `${base}/opt-in`, { enabled: false }, fx.superUser);
  assert.equal(disabled.opt_in.enabled, false);
  await fx.store.auditWritten();
  assert.equal((await oldSql(fx.store.pg).get("SELECT count(*) n FROM audit WHERE action='rsi_console.opt_out' AND repository_id='101'")).n, 1);
  const afterDisable = await fx.rsi('GET', base, {}, fx.projectAdmin);
  assert.deepEqual(afterDisable.history, []);
  assert.deepEqual(afterDisable.audit, []);
});

test('project admins read only non-sensitive promotion/rollback summaries and audit rows', async t => {
  const fx = await rsiFixture(t);
  const base = '/api/repositories/101/rsi-console';
  await fx.rsi('POST', `${base}/opt-in`, { enabled: true }, fx.superUser);
  const { candidate, pairing } = await seedPassingPromotion(fx);
  const skillPath = `/api/repositories/101/skills/${encodeURIComponent(fx.skillId)}/candidates/${candidate.id}`;
  // A project admin cannot preview the gate or promote; the super admin runs the real flow.
  await assert.rejects(
    () => fx.callPromotion('GET', `${skillPath}/promotion-gate?eval_id=${pairing.id}`, {}, fx.projectAdmin),
    error => error.status === 403 && error.code === 'super_admin_required',
  );
  const promoted = await fx.callPromotion('POST', `${skillPath}/promote`, { eval_id: pairing.id });
  assert.equal(promoted.promotion.version, 2);
  const rolledBack = await fx.callPromotion('POST', `${skillPath}/rollback`, { reason: 'rollback reason for project history' });
  assert.equal(rolledBack.rollback.from_version, 2);
  assert.equal(rolledBack.rollback.to_version, 1);
  await fx.store.auditWritten();

  // The stored event carries the full self-describing rollback detail (actor, time, target,
  // from→to pointers, reason, linked eval_id and gate decision).
  const stored = await oldSql(fx.store.pg).get(
    "SELECT detail, actor, created_at FROM skill_candidate_events WHERE candidate_id=? AND event='rolled_back'",
    candidate.id,
  );
  const detail = JSON.parse(stored.detail);
  assert.equal(detail.reason, 'rollback reason for project history');
  assert.equal(detail.from_version, 2);
  assert.equal(detail.to_version, 1);
  assert.equal(detail.eval_id, pairing.id);
  assert.equal(detail.decision.verdict, 'promote');
  assert.deepEqual(detail.target, { skill_id: fx.skillId, candidate_id: candidate.id, base_version: 1 });
  assert.equal(stored.actor, 'admin-1');
  assert.equal(detail.actor, 'admin-1');
  assert.match(stored.created_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(detail.rolled_back_at, /^\d{4}-\d{2}-\d{2}T/);

  const view = await fx.rsi('GET', base, {}, fx.projectAdmin);
  assert.equal(view.opt_in.enabled, true);
  assert.deepEqual(view.history.map(entry => entry.event), ['rolled_back', 'promoted']);
  const rollbackEntry = view.history[0];
  assert.equal(rollbackEntry.skill_id, fx.skillId);
  assert.equal(rollbackEntry.candidate_id, candidate.id);
  assert.equal(rollbackEntry.from_version, 2);
  assert.equal(rollbackEntry.to_version, 1);
  assert.equal(rollbackEntry.reason, 'rollback reason for project history');
  assert.equal(rollbackEntry.eval_id, pairing.id);
  assert.deepEqual(rollbackEntry.decision, { verdict: 'promote' });
  assert.equal(rollbackEntry.actor, 'admin-1');
  assert.match(rollbackEntry.rolled_back_at, /^\d{4}-\d{2}-\d{2}T/);
  const promotionEntry = view.history[1];
  assert.equal(promotionEntry.version, 2);
  assert.equal(promotionEntry.previous_version, 1);
  assert.equal(promotionEntry.eval_id, pairing.id);
  assert.deepEqual(promotionEntry.decision, { verdict: 'promote' });
  assert.deepEqual(view.audit.map(row => row.action), ['skill_candidate.rolled_back', 'skill_candidate.promoted', 'rsi_console.opt_in']);
  for (const row of view.audit) {
    assert.deepEqual(Object.keys(row).sort(), ['action', 'created_at', 'id', 'resource_id', 'seq', 'user_id']);
  }

  // Only non-sensitive fields cross the boundary: no proposal files, task prompt/expected,
  // pairing per-task results, model output, replay report or gate cost/score numbers.
  const serialized = JSON.stringify(view);
  for (const sentinel of ['Proposed v2.', 'Seeded v1.', 'ACK', 'expected', 'observed', 'files', 'baseline_valid', 'candidate_valid', 'cost_ratio', 'Run the promotion drill']) {
    assert.equal(serialized.includes(sentinel), false, `project-admin summary must not leak ${sentinel}`);
  }
  for (const entry of view.history) {
    assert.deepEqual(Object.keys(entry).sort(), [
      'actor', 'candidate_id', 'created_at', 'decision', 'eval_id', 'event', 'from_version', 'id',
      'previous_version', 'reason', 'rolled_back_at', 'skill_id', 'to_version', 'version',
    ]);
  }

  // The same non-sensitive read works for a super admin, while an ordinary member stays barred
  // even after the project opted in.
  const adminView = await fx.rsi('GET', base, {}, fx.superUser);
  assert.deepEqual(adminView.history, view.history);
  const member = await rsiError(fx, 'GET', base, {}, fx.member);
  assert.equal(member.status, 403);
});

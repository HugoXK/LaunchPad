import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
import { createEvalSet, createEvalTask } from '../../../../dist/eval/service.js';
import { createConsoleSkill } from '../../../../dist/roles/skill-library.js';
import { createEvalCandidate } from '../../../../dist/eval/candidates.js';
import {
  attachEvalRsiRun,
  createEvalRun,
  finalizeEvalRun,
  recordEvalResult,
} from '../../../../dist/eval/runs.js';
import {
  decideAndRecordEvalGate,
  listEvalGateDecisions,
  measureEvalNoiseBand,
  promoteEvalCandidate,
  rollbackEvalCandidate,
} from '../../../../dist/eval/gate.js';

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eval-gate-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'control.sqlite');
}

function validSkillMd(name, body = '# Instructions\n\nFollow the checklist.\n') {
  return `---\nname: ${name}\ndescription: Structured triage workflow.\n---\n\n${body}`;
}

function seedBank(store) {
  store.run("INSERT INTO accounts(id,name,type,credentials,created_at) VALUES(?,?,?,'{}',?)", 'acct-1', 'acct', 'github_app', new Date().toISOString());
  store.run('INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', 'repo-1', 'owner/repo-1', 'owner-1', 'acct-1');
  const set = createEvalSet(store, { repository_id: 'repo-1', name: 'Bank' }, 'admin');
  const first = createEvalTask(store, set.id, { split: 'validation', title: 'A', prompt: 'task a', expected: { ok: true } }, 'admin');
  const second = createEvalTask(store, set.id, { split: 'validation', title: 'B', prompt: 'task b', expected: { ok: true } }, 'admin');
  const skill = createConsoleSkill(store, 'repo-1', {
    slug: 'triage',
    files: [{ path: 'SKILL.md', content: validSkillMd('triage') }],
  }, 'admin').skill;
  return { set, first, second, skill };
}

const BUNDLE = {
  files: { 'AGENTS.md': '# Role\n\nAnswer with a unified diff.\n' },
  scope: { editable: ['AGENTS.md', 'skills/**'] },
};

function completedRun(store, set, tasks, correct, tokens, options = {}) {
  const { run } = createEvalRun(store, {
    set_id: set.id,
    split: 'validation',
    target: options.target ?? BUNDLE,
    ...(options.candidateId ? { candidate_id: options.candidateId } : {}),
  }, 'admin');
  attachEvalRsiRun(store, run.id, { runtime_id: options.runtime_id ?? 'rt-1' });
  for (const task of tasks) {
    recordEvalResult(store, run.id, { task_id: task.id, status: 'graded', scores: { correct, tokens } });
  }
  finalizeEvalRun(store, run.id, 'completed', 'admin');
  return run;
}

const guard = async () => ({ ok: true, violations: [] });

function validatedCandidate(store, set, skill) {
  return createEvalCandidate(store, {
    set_id: set.id,
    skill_id: skill.id,
    parent_version: skill.latest_version,
    scope: { editable: ['SKILL.md'], no_access: [] },
    changes: [{ path: 'SKILL.md', change: 'modified' }],
  }, 'admin', { guard });
}

/** A deterministic stand-in for the CO-RSI sidecar's `judge`. */
function kernel({ accepted = true, branch = 'gain', reason = 'accepted' } = {}) {
  return async request => ({
    accepted,
    reason,
    branch,
    delta_score: request.candidate.score - request.parent.score,
    delta_cost: (request.candidate.cost - request.parent.cost) / request.parent.cost,
    floor_ok: true,
    cost_ok: true,
    cost_allowance: 1,
    required_delta: request.delta,
  });
}

test('a better candidate is promoted and the next skill version is minted', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set, first, second, skill } = seedBank(store);
  const candidate = await validatedCandidate(store, set, skill);

  const parentRun = completedRun(store, set, [first, second], 0, 100);
  const candidateRun = completedRun(store, set, [first, second], 1, 100, { candidateId: candidate.id });

  const decision = await decideAndRecordEvalGate(store, candidate.id, {
    parent_run_id: parentRun.id, candidate_run_id: candidateRun.id, noise_band: 0,
  }, 'admin', kernel());
  assert.equal(decision.decision, 'promoted');
  assert.equal(decision.delta, 1);
  assert.equal(decision.kernel.branch, 'gain');

  const promoted = promoteEvalCandidate(store, decision.id, {
    files: [{ path: 'SKILL.md', content: validSkillMd('triage', '# Instructions\n\nUse the new checklist.\n') }],
  }, 'admin');
  assert.equal(promoted.version, 2);
  assert.equal(promoted.candidate.status, 'promoted');
  assert.equal(Number(store.get('SELECT latest_version FROM skills WHERE id=?', skill.id).latest_version), 2);
  assert.equal(listEvalGateDecisions(store, candidate.id)[0].promoted_version, 2);
});

test('a candidate inside the noise band is rejected as noise', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set, first, second, skill } = seedBank(store);
  const candidate = await validatedCandidate(store, set, skill);
  const parentRun = completedRun(store, set, [first, second], 0.5, 100);
  const candidateRun = completedRun(store, set, [first, second], 0.55, 100, { candidateId: candidate.id });

  const decision = await decideAndRecordEvalGate(store, candidate.id, {
    parent_run_id: parentRun.id, candidate_run_id: candidateRun.id, noise_band: 0.1,
  }, 'admin', kernel({ accepted: false, branch: 'within_band', reason: 'cost_rule' }));
  assert.equal(decision.decision, 'rejected');
  assert.deepEqual(decision.reasons, ['cost_rule']);
  assert.throws(() => promoteEvalCandidate(store, decision.id, {
    files: [{ path: 'SKILL.md', content: validSkillMd('triage', '# other') }],
  }, 'admin'), /eval_gate_not_promoted/);
});

test('a candidate over the token ceiling is rejected with token_ratio_exceeded', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set, first, second, skill } = seedBank(store);
  const candidate = await validatedCandidate(store, set, skill);
  const parentRun = completedRun(store, set, [first, second], 0, 100);
  const candidateRun = completedRun(store, set, [first, second], 1, 500, { candidateId: candidate.id });

  const decision = await decideAndRecordEvalGate(store, candidate.id, {
    parent_run_id: parentRun.id, candidate_run_id: candidateRun.id, max_token_ratio: 1.2,
  }, 'admin', kernel());
  assert.equal(decision.decision, 'rejected');
  assert.deepEqual(decision.reasons, ['token_ratio_exceeded']);
  assert.equal(decision.token_ratio, 5);
});

test('an incomplete run is insufficient, never promoted', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set, first, second, skill } = seedBank(store);
  const candidate = await validatedCandidate(store, set, skill);
  const parentRun = completedRun(store, set, [first, second], 1, 100);
  const { run } = createEvalRun(store, { set_id: set.id, split: 'validation', target: BUNDLE, candidate_id: candidate.id }, 'admin');
  attachEvalRsiRun(store, run.id, { runtime_id: 'rt-1' });
  recordEvalResult(store, run.id, { task_id: first.id, status: 'graded', scores: { correct: 1, tokens: 100 } });
  finalizeEvalRun(store, run.id, 'completed', 'admin');

  const decision = await decideAndRecordEvalGate(store, candidate.id, {
    parent_run_id: parentRun.id, candidate_run_id: run.id,
  }, 'admin', kernel());
  assert.equal(decision.decision, 'insufficient');
  assert.deepEqual(decision.reasons, ['incomplete_run']);
});

test('runs with different runtime ids are not comparable', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set, first, second, skill } = seedBank(store);
  const candidate = await validatedCandidate(store, set, skill);
  const parentRun = completedRun(store, set, [first, second], 0, 100);
  const candidateRun = completedRun(store, set, [first, second], 1, 100, {
    candidateId: candidate.id, runtime_id: 'rt-2',
  });

  const decision = await decideAndRecordEvalGate(store, candidate.id, {
    parent_run_id: parentRun.id, candidate_run_id: candidateRun.id,
  }, 'admin', kernel());
  assert.equal(decision.decision, 'insufficient');
  assert.deepEqual(decision.reasons, ['runtime_mismatch']);
});

test('a broken gate sidecar fails closed', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set, first, second, skill } = seedBank(store);
  const candidate = await validatedCandidate(store, set, skill);
  const parentRun = completedRun(store, set, [first, second], 0, 100);
  const candidateRun = completedRun(store, set, [first, second], 1, 100, { candidateId: candidate.id });

  await assert.rejects(decideAndRecordEvalGate(store, candidate.id, {
    parent_run_id: parentRun.id, candidate_run_id: candidateRun.id,
  }, 'admin', async () => { throw new Error('sidecar down'); }), /eval_gate_unavailable/);
  assert.equal(listEvalGateDecisions(store, candidate.id).length, 0);
});

test('the noise band is the absolute difference between two same-artifact runs', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set, first, second } = seedBank(store);
  const a = completedRun(store, set, [first, second], 1, 100);
  const b = completedRun(store, set, [first, second], 0.5, 100);
  const measured = measureEvalNoiseBand(store, a.id, b.id);
  assert.equal(measured.noise_band, 0.5);
  assert.equal(measured.runtime_id, 'rt-1');
});

test('a measured band from another runtime is refused', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set, first, second, skill } = seedBank(store);
  const a = completedRun(store, set, [first, second], 1, 100);
  const b = completedRun(store, set, [first, second], 0.5, 100, { runtime_id: 'rt-2' });
  assert.throws(() => measureEvalNoiseBand(store, a.id, b.id), /eval_noise_band_runtime_mismatch/);
});

test('a promotion can be rolled back to the parent version without rewriting history', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set, first, second, skill } = seedBank(store);
  const candidate = await validatedCandidate(store, set, skill);
  const parentRun = completedRun(store, set, [first, second], 0, 100);
  const candidateRun = completedRun(store, set, [first, second], 1, 100, { candidateId: candidate.id });
  const decision = await decideAndRecordEvalGate(store, candidate.id, {
    parent_run_id: parentRun.id, candidate_run_id: candidateRun.id,
  }, 'admin', kernel());
  promoteEvalCandidate(store, decision.id, {
    files: [{ path: 'SKILL.md', content: validSkillMd('triage', '# new') }],
  }, 'admin');

  const rolledBack = rollbackEvalCandidate(store, candidate.id, 'admin');
  assert.equal(rolledBack.status, 'rolled_back');
  const rows = store.all('SELECT version, files FROM skill_versions WHERE skill_id=? ORDER BY version', skill.id);
  assert.equal(rows.length, 3);
  const restored = JSON.parse(rows[2].files).find(file => file.path === 'SKILL.md').content;
  assert.match(restored, /Follow the checklist/);
});

test('promotion refuses files that do not match the validated diff', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set, first, second, skill } = seedBank(store);
  const candidate = await validatedCandidate(store, set, skill);
  const parentRun = completedRun(store, set, [first, second], 0, 100);
  const candidateRun = completedRun(store, set, [first, second], 1, 100, { candidateId: candidate.id });
  const decision = await decideAndRecordEvalGate(store, candidate.id, {
    parent_run_id: parentRun.id, candidate_run_id: candidateRun.id,
  }, 'admin', kernel());

  // `extra.md` was never declared in the validated diff.
  assert.throws(() => promoteEvalCandidate(store, decision.id, {
    files: [
      { path: 'SKILL.md', content: validSkillMd('triage', '# new') },
      { path: 'extra.md', content: '# not declared' },
    ],
  }, 'admin'), /eval_candidate_artifact_mismatch/);
});

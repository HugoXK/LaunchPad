import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
import { createConsoleSkill, updateConsoleSkill } from '../../../../dist/roles/skill-library.js';
import { roleConfiguration, saveConfiguration } from '../../../../dist/roles/definition.js';
import { createEvalCohort, getEvalCohort } from '../../../../dist/eval/cohort.js';
import {
  applyEvalCanaryDecision,
  decideAndRecordEvalCanary,
  evalCanaryEvidence,
  listEvalCanaryDecisions,
  sweepEvalCanaries,
} from '../../../../dist/eval/canary.js';

const HEAD = 'a'.repeat(40);
const NOW = '2026-01-01T00:00:00.000Z';

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eval-canary-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'control.sqlite');
}

function skillMd(body) {
  return `---\nname: review-triage\ndescription: Structured review triage.\n---\n\n${body}`;
}

function seedRepository(store) {
  store.run("INSERT INTO accounts(id,name,type,credentials,created_at) VALUES(?,?,?,'{}',?)", 'acct-1', 'acct', 'github_app', NOW);
  store.run('INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', 'repo-1', 'owner/repo-1', 'owner-1', 'acct-1');
}

function seedSkill(store, slug = 'review-triage') {
  const skill = createConsoleSkill(store, 'repo-1', {
    slug,
    files: [{ path: 'SKILL.md', content: skillMd('# Checklist\n\nReport every defect.') }],
  }, 'admin').skill;
  updateConsoleSkill(store, 'repo-1', skill.id, {
    expected_version: 1,
    files: [{ path: 'SKILL.md', content: skillMd('# Checklist\n\nReport every defect and its impact.') }],
  }, 'admin');
  return skill;
}

function seedRoles(store, skills) {
  const items = skills.map(skill => ({ skill_id: skill.id, version: 1 }));
  const config = {
    schema: 2, revision: 1, enabled: true,
    controller: { role: 'manager', entries: { development: true, request: true, review: true, actions: true } },
    roles: [
      { role_id: 'manager', kind: 'controller', enabled: true, name: 'Manager', responsibility: 'Manage', persona_prompt: 'Manage.', skill_bundle_refs: [] },
      { role_id: 'reviewer', kind: 'observer', enabled: true, name: 'Reviewer', responsibility: 'Review', persona_prompt: 'Review.', skill_bundle_refs: [{ id: 'bundle-1', revision: 1, content_hash: 'x' }] },
      { role_id: 'dev', kind: 'writer', enabled: true, name: 'Developer', responsibility: 'Build', persona_prompt: 'Build.', skill_bundle_refs: [{ id: 'bundle-1', revision: 1, content_hash: 'x' }] },
    ],
    skills: [{ id: 'bundle-1', revision: 1, content_hash: 'x', source: { type: 'library', items }, files: [] }],
  };
  store.run('INSERT INTO settings(key,value) VALUES(?,?)', 'roles:repo-1', JSON.stringify(config));
}

function createCohort(store, skill) {
  return createEvalCohort(store, {
    repository_id: 'repo-1',
    name: 'Reviewer canary',
    work: 'review',
    role: 'reviewer',
    skill_id: skill.id,
    control_version: 1,
    candidate_version: 2,
    traffic_bps: 5_000,
  }, 'admin');
}

let sequence = 0;
function seedEpisode(store, cohort, arm, options = {}) {
  sequence += 1;
  const taskId = `task-${sequence}`;
  store.run(
    `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input,phase,attempt,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    taskId, 'repo-1', 'review.pr', options.failed ? 'failed' : 'succeeded', 'Review', 7, HEAD,
    '{"target":{"type":"pr","number":7}}', 'done', 1, NOW, NOW,
  );
  store.run(
    `INSERT INTO eval_cohort_assignments(id,cohort_id,task_id,repository_id,arm,unit,skill_id,applied_version,fallback_reason,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
    `assign-${sequence}`, cohort.id, taskId, 'repo-1', arm, taskId, cohort.skill_id,
    arm === 'candidate' ? cohort.candidate_version : cohort.control_version, null, NOW,
  );
  const signals = options.quality
    ? { attempts: 1, findings: 1, human_updates: 0, head_moves_after_review: 0 }
    : { attempts: 1, findings: 1, human_updates: 1, head_moves_after_review: 0 };
  store.run(
    `INSERT INTO eval_experiences(id,task_id,repository_id,work,role,model,harness,subject_kind,subject_number,head_sha,
       outcome,status,error_code,artifacts,signals,evidence,started_at,ended_at,recorded_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    `exp-${sequence}`, taskId, 'repo-1', 'review', 'reviewer', 'local_config:pi@1.2.3', 'pi', 'pr', 7, HEAD,
    options.failed ? 'failed' : 'delivered', options.failed ? 'failed' : 'completed',
    options.failed ? 'acceptance_failed' : null, '{}', JSON.stringify(signals), '[]', NOW, NOW, NOW,
  );
  return { taskId, assignmentId: `assign-${sequence}` };
}

function seedArm(store, cohort, arm, count, quality, failed = 0) {
  for (let index = 0; index < count; index += 1) {
    seedEpisode(store, cohort, arm, { quality: index < quality, failed: index < failed });
  }
}

function fresh(t, { skills = 1 } = {}) {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  const created = Array.from({ length: skills }, (_, index) => seedSkill(store, index ? 'review-triage-' + index : 'review-triage'));
  seedRoles(store, created);
  return { store, skills: created };
}

test('evidence counts recorded episodes and never treats unrecorded work as a zero', t => {
  const { store, skills } = fresh(t);
  const cohort = createCohort(store, skills[0]);
  seedArm(store, cohort, 'control', 4, 2);
  seedArm(store, cohort, 'candidate', 2, 1);
  store.run(
    `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input,phase,attempt,created_at,updated_at)
     VALUES('pending','repo-1','review.pr','queued','Review',7,NULL,'{}','waiting',1,?,?)`, NOW, NOW,
  );
  store.run(
    `INSERT INTO eval_cohort_assignments(id,cohort_id,task_id,repository_id,arm,unit,skill_id,applied_version,fallback_reason,created_at)
     VALUES('assign-pending',?,'pending','repo-1','candidate','pending',?,2,NULL,?)`, cohort.id, cohort.skill_id, NOW,
  );

  const evidence = evalCanaryEvidence(store, cohort.id);
  assert.equal(evidence.control.assignments, 4);
  assert.equal(evidence.control.recorded, 4);
  assert.equal(evidence.control.quality_failures, 2);
  assert.equal(evidence.candidate.assignments, 3);
  assert.equal(evidence.candidate.recorded, 2);
  assert.equal(evidence.contaminated, false);
});

test('a winning reviewer candidate is promoted under a new configuration revision and stops the cohort', t => {
  const { store, skills } = fresh(t);
  const cohort = createCohort(store, skills[0]);
  seedArm(store, cohort, 'control', 40, 20);
  seedArm(store, cohort, 'candidate', 40, 8);

  const decision = decideAndRecordEvalCanary(store, cohort.id, {}, 'admin');
  assert.equal(decision.decision, 'promote');
  assert.equal(decision.applied_at, null);
  assert.equal(decision.primary.delta, 0.3);

  const applied = applyEvalCanaryDecision(store, decision.id, 'admin');
  assert.equal(applied.applied_action, 'role_rebound');
  assert.equal(applied.applied_version, 2);
  assert.equal(applied.applied_config_revision, 2);
  assert.ok(applied.applied_at);

  assert.equal(getEvalCohort(store, cohort.id).status, 'stopped');
  assert.equal(getEvalCohort(store, cohort.id).stop_reason, 'canary_promoted');

  const config = roleConfiguration(store, 'repo-1');
  const reviewer = config.roles.find(role => role.role_id === 'reviewer');
  const dev = config.roles.find(role => role.role_id === 'dev');
  assert.equal(reviewer.skill_bundle_refs.length, 1);
  assert.match(reviewer.skill_bundle_refs[0].id, /^canary-/);
  assert.equal(config.skills.find(bundle => bundle.id === reviewer.skill_bundle_refs[0].id).source.items[0].version, 2);
  // The other role never inherits the experiment: it still points at the original bundle and control version.
  assert.equal(dev.skill_bundle_refs[0].id, 'bundle-1');
  assert.equal(config.skills.find(bundle => bundle.id === 'bundle-1').source.items[0].version, 1);
});

test('a promotion changes only the bundle refs and keeps the role’s configured fields', t => {
  const { store, skills } = fresh(t);
  saveConfiguration(store, 'repo-1', {
    expected_revision: roleConfiguration(store, 'repo-1').revision,
    roles: [{
      role_id: 'reviewer',
      enabled: false,
      name: 'Custom Reviewer',
      responsibility: 'Custom responsibility',
      persona_prompt: 'Custom persona.',
      budget_policy_ref: { id: 'bounded', max_turns: 12 },
    }],
  }, 'admin');

  const cohort = createCohort(store, skills[0]);
  seedArm(store, cohort, 'control', 40, 20);
  seedArm(store, cohort, 'candidate', 40, 8);
  const decision = decideAndRecordEvalCanary(store, cohort.id, {}, 'admin');
  assert.equal(decision.decision, 'promote');

  const before = roleConfiguration(store, 'repo-1').roles.find(role => role.role_id === 'reviewer');
  assert.equal(before.enabled, false);
  assert.equal(before.name, 'Custom Reviewer');

  applyEvalCanaryDecision(store, decision.id, 'admin');

  const after = roleConfiguration(store, 'repo-1').roles.find(role => role.role_id === 'reviewer');
  assert.equal(after.enabled, false);
  assert.equal(after.name, 'Custom Reviewer');
  assert.equal(after.responsibility, 'Custom responsibility');
  assert.equal(after.persona_prompt, 'Custom persona.');
  assert.equal(after.budget_policy_ref.id, 'bounded');
  assert.equal(after.budget_policy_ref.max_turns, 12);
  assert.match(after.skill_bundle_refs[0].id, /^canary-/);
});

test('a regression stops new enrolment but leaves in-flight work on its arm and changes no configuration', t => {
  const { store, skills } = fresh(t);
  const cohort = createCohort(store, skills[0]);
  seedArm(store, cohort, 'control', 40, 20);
  const candidate = [];
  for (let index = 0; index < 40; index += 1) candidate.push(seedEpisode(store, cohort, 'candidate', { quality: index < 20, failed: index < 10 }));

  const before = roleConfiguration(store, 'repo-1').revision;
  const decision = decideAndRecordEvalCanary(store, cohort.id, {}, 'admin');
  assert.equal(decision.decision, 'rollback');
  assert.ok(decision.reasons.includes('failure_regression'));

  const applied = applyEvalCanaryDecision(store, decision.id, 'admin');
  assert.equal(applied.applied_action, 'cohort_stopped');
  assert.equal(getEvalCohort(store, cohort.id).status, 'stopped');
  assert.equal(roleConfiguration(store, 'repo-1').revision, before);

  const stored = store.get('SELECT * FROM eval_cohort_assignments WHERE id=?', candidate[0].assignmentId);
  assert.equal(stored.arm, 'candidate');
  assert.equal(stored.applied_version, 2);
});

test('the sweeper applies safety rollbacks automatically and never auto-promotes', t => {
  const { store, skills } = fresh(t);
  const cohort = createCohort(store, skills[0]);
  seedArm(store, cohort, 'control', 40, 20);
  seedArm(store, cohort, 'candidate', 40, 20, 40);

  const result = sweepEvalCanaries(store, { actor: 'system' });
  assert.equal(result.evaluated, 1);
  assert.equal(result.rollbacks_applied, 1);
  assert.equal(result.promotions_recorded, 0);
  assert.equal(result.decisions[0].applied_action, 'cohort_stopped');
  assert.equal(getEvalCohort(store, cohort.id).status, 'stopped');
});

test('repeated identical evidence is recorded once', t => {
  const { store, skills } = fresh(t);
  const cohort = createCohort(store, skills[0]);
  seedArm(store, cohort, 'control', 40, 20);
  seedArm(store, cohort, 'candidate', 40, 20);

  const first = decideAndRecordEvalCanary(store, cohort.id, {}, 'admin');
  const second = decideAndRecordEvalCanary(store, cohort.id, {}, 'admin');
  assert.equal(second.id, first.id);
  assert.equal(listEvalCanaryDecisions(store, cohort.id).total, 1);
});

test('a stale promote cannot reverse a newer rollback verdict', t => {
  const { store, skills } = fresh(t);
  const cohort = createCohort(store, skills[0]);
  seedArm(store, cohort, 'control', 40, 20);
  seedArm(store, cohort, 'candidate', 40, 8);

  const promote = decideAndRecordEvalCanary(store, cohort.id, {}, 'admin');
  assert.equal(promote.decision, 'promote');

  seedArm(store, cohort, 'candidate', 10, 0, 10);
  const rollback = decideAndRecordEvalCanary(store, cohort.id, {}, 'admin');
  assert.equal(rollback.decision, 'rollback');
  assert.ok(rollback.reasons.includes('failure_regression'));

  assert.throws(
    () => applyEvalCanaryDecision(store, promote.id, 'admin'),
    /eval_canary_stale_decision/,
  );
  assert.equal(getEvalCohort(store, cohort.id).status, 'active');
  const before = roleConfiguration(store, 'repo-1');
  assert.equal(before.roles.find(role => role.role_id === 'reviewer').skill_bundle_refs[0].id, 'bundle-1');

  const applied = applyEvalCanaryDecision(store, rollback.id, 'admin');
  assert.equal(applied.applied_action, 'cohort_stopped');
  assert.equal(getEvalCohort(store, cohort.id).status, 'stopped');
});

test('a hold verdict cannot be applied', t => {
  const { store, skills } = fresh(t);
  const cohort = createCohort(store, skills[0]);
  seedArm(store, cohort, 'control', 40, 20);
  seedArm(store, cohort, 'candidate', 40, 19);

  const decision = decideAndRecordEvalCanary(store, cohort.id, {}, 'admin');
  assert.equal(decision.decision, 'hold');
  assert.throws(() => applyEvalCanaryDecision(store, decision.id, 'admin'), /eval_canary_not_actionable/);
});

test('promotion refuses to overwrite a role whose live binding already moved', t => {
  const { store, skills } = fresh(t);
  const cohort = createCohort(store, skills[0]);
  seedArm(store, cohort, 'control', 40, 20);
  seedArm(store, cohort, 'candidate', 40, 5);
  const decision = decideAndRecordEvalCanary(store, cohort.id, {}, 'admin');
  assert.equal(decision.decision, 'promote');

  const raw = JSON.parse(store.get("SELECT value FROM settings WHERE key='roles:repo-1'").value);
  raw.skills[0].source.items[0].version = 2;
  store.run("UPDATE settings SET value=? WHERE key='roles:repo-1'", JSON.stringify(raw));

  assert.throws(() => applyEvalCanaryDecision(store, decision.id, 'admin'), /eval_canary_control_drifted/);
  assert.equal(getEvalCohort(store, cohort.id).status, 'active');
});

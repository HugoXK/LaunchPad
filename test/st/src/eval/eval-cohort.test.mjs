import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
import { createConsoleSkill, updateConsoleSkill } from '../../../../dist/roles/skill-library.js';
import { resolveRoleBoundBundles } from '../../../../dist/roles/definition.js';
import {
  assignEvalCohort,
  createEvalCohort,
  evalCohortArm,
  evalCohortReport,
  evalCohortSkillOverrides,
  listEvalCohortAssignments,
  setEvalCohortStatus,
} from '../../../../dist/eval/cohort.js';
import { recordEvalExperience } from '../../../../dist/eval/experience.js';

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eval-cohort-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'control.sqlite');
}

function skillMd(body) {
  return `---\nname: review-triage\ndescription: Structured review triage.\n---\n\n${body}`;
}

function seed(store) {
  const now = new Date().toISOString();
  store.run("INSERT INTO accounts(id,name,type,credentials,created_at) VALUES(?,?,?,'{}',?)", 'acct-1', 'acct', 'github_app', now);
  store.run('INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', 'repo-1', 'owner/repo-1', 'owner-1', 'acct-1');
  const skill = createConsoleSkill(store, 'repo-1', {
    slug: 'review-triage',
    files: [{ path: 'SKILL.md', content: skillMd('# Checklist\n\nReport every defect.') }],
  }, 'admin').skill;
  updateConsoleSkill(store, 'repo-1', skill.id, {
    expected_version: 1,
    files: [{ path: 'SKILL.md', content: skillMd('# Checklist\n\nReport every defect and its impact.') }],
  }, 'admin');
  return skill;
}

function seedTask(store, id, kind = 'review.pr', status = 'succeeded') {
  store.run(
    `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input,phase,attempt,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, 'repo-1', kind, status, 'Review PR', 7, 'a'.repeat(40), '{"target":{"type":"pr","number":7}}',
    'done', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
  );
  return store.get('SELECT * FROM tasks WHERE id=?', id);
}

function cohort(store, skill, overrides = {}) {
  return createEvalCohort(store, {
    repository_id: 'repo-1',
    name: 'Reviewer wording experiment',
    work: 'review',
    role: 'reviewer',
    skill_id: skill.id,
    control_version: 1,
    candidate_version: 2,
    traffic_bps: 5_000,
    ...overrides,
  }, 'admin');
}

test('arm assignment is deterministic per task and independent of order', () => {
  const first = evalCohortArm('cohort-1', 'task-1', 5_000);
  assert.equal(evalCohortArm('cohort-1', 'task-1', 5_000), first);
  assert.equal(evalCohortArm('cohort-1', 'task-1', 0), 'control');
  assert.equal(evalCohortArm('cohort-1', 'task-1', 10_000), 'candidate');
  const arms = new Set();
  for (let index = 0; index < 400; index += 1) arms.add(evalCohortArm('cohort-1', 'task-' + index, 5_000));
  assert.deepEqual([...arms].sort(), ['candidate', 'control']);
});

test('a read-only role can be experimented on and the control must be the live version', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const skill = seed(store);

  assert.throws(() => cohort(store, skill, { role: 'dev' }), /eval_cohort_role_not_read_only/);
  assert.throws(() => cohort(store, skill, { control_version: 1, candidate_version: 1 }), /eval_cohort_same_version/);
  assert.throws(() => cohort(store, skill, { traffic_bps: 0 }), /eval_invalid_traffic_bps/);
  assert.throws(() => cohort(store, skill, { traffic_bps: 60_000 }), /eval_invalid_traffic_bps/);

  const created = cohort(store, skill);
  assert.equal(created.status, 'active');
  assert.equal(created.control_version, 1);
  assert.equal(created.candidate_version, 2);
  assert.equal(created.candidate_content_hash.length, 64);
  assert.throws(() => cohort(store, skill), /eval_cohort_conflict/);
});

test('an experiment whose skill is not bound to the role is rejected', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const skill = seed(store);
  store.run('INSERT INTO settings(key,value) VALUES(?,?)', 'roles:repo-1', JSON.stringify({
    roles: [{ role_id: 'reviewer', kind: 'observer', skill_bundle_refs: [{ id: 'bundle-1', revision: 1, content_hash: 'x' }] }],
    skills: [{ id: 'bundle-1', revision: 1, source: { type: 'library', items: [{ skill_id: 'another-skill', version: 1 }] } }],
  }));
  assert.throws(() => cohort(store, skill), /eval_cohort_skill_not_bound/);

  store.run("UPDATE settings SET value=? WHERE key='roles:repo-1'", JSON.stringify({
    roles: [{ role_id: 'reviewer', kind: 'observer', skill_bundle_refs: [{ id: 'bundle-1', revision: 1, content_hash: 'x' }] }],
    skills: [{ id: 'bundle-1', revision: 1, source: { type: 'library', items: [{ skill_id: skill.id, version: 2 }] } }],
  }));
  assert.throws(() => cohort(store, skill), /eval_cohort_control_mismatch/);

  store.run("UPDATE settings SET value=? WHERE key='roles:repo-1'", JSON.stringify({
    roles: [{ role_id: 'reviewer', kind: 'observer', skill_bundle_refs: [{ id: 'bundle-1', revision: 1, content_hash: 'x' }] }],
    skills: [{ id: 'bundle-1', revision: 1, source: { type: 'library', items: [{ skill_id: skill.id, version: 1 }] } }],
  }));
  assert.equal(cohort(store, skill).control_version, 1);
});

test('a task keeps its arm after the cohort stops, and new tasks stop enrolling', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const skill = seed(store);
  const created = cohort(store, skill);

  let candidateTask = null;
  for (let index = 0; index < 50 && !candidateTask; index += 1) {
    const id = 'task-' + index;
    seedTask(store, id);
    if (evalCohortArm(created.id, id, created.traffic_bps) === 'candidate') candidateTask = store.get('SELECT * FROM tasks WHERE id=?', id);
  }
  assert.ok(candidateTask, 'expected at least one candidate task');

  const assignment = assignEvalCohort(store, candidateTask, 'reviewer');
  assert.equal(assignment.arm, 'candidate');
  assert.equal(assignment.applied_version, 2);
  assert.deepEqual(evalCohortSkillOverrides(store, candidateTask, 'reviewer'), { [skill.id]: 2 });

  setEvalCohortStatus(store, created.id, 'stopped', 'admin', 'done');
  seedTask(store, 'task-late');
  const late = store.get("SELECT * FROM tasks WHERE id='task-late'");
  assert.equal(assignEvalCohort(store, late, 'reviewer'), null);
  // The already-assigned task is never flipped by a later stop.
  assert.equal(assignEvalCohort(store, candidateTask, 'reviewer').arm, 'candidate');
});

test('a different role in the same task never inherits the experiment arm', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const skill = seed(store);
  const created = cohort(store, skill);
  seedTask(store, 'task-1');
  const task = store.get("SELECT * FROM tasks WHERE id='task-1'");
  assert.ok(assignEvalCohort(store, task, 'reviewer'));
  assert.equal(assignEvalCohort(store, task, 'dev'), null);
  assert.equal(assignEvalCohort(store, task, 'reviewer').cohort_id, created.id);
});

test('the report compares observed outcomes and review signals per arm', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const skill = seed(store);
  const created = cohort(store, skill);

  const tasks = [];
  for (let index = 0; index < 4; index += 1) {
    const id = 'task-' + index;
    seedTask(store, id, 'review.pr', index === 0 ? 'failed' : 'succeeded');
    tasks.push(store.get('SELECT * FROM tasks WHERE id=?', id));
  }
  for (const task of tasks) assignEvalCohort(store, task, 'reviewer');
  for (const task of tasks) recordEvalExperience(store, task.id, { audit: false });

  const report = evalCohortReport(store, created.id);
  assert.equal(report.control.assignments + report.candidate.assignments, 4);
  assert.equal(report.unrecorded, 0);
  const recorded = report.control.recorded + report.candidate.recorded;
  assert.equal(recorded, 4);
  const failed = (report.control.outcomes.failed ?? 0) + (report.candidate.outcomes.failed ?? 0);
  assert.equal(failed, 1);
  assert.ok(report.control.assignments === 0 || report.control.metrics.findings.n === report.control.recorded);
  const controlRecorded = report.control.recorded, candidateRecorded = report.candidate.recorded;
  assert.equal(report.control.failure_rate, controlRecorded ? (report.control.outcomes.failed ?? 0) / controlRecorded : 0);
  assert.equal(report.candidate.failure_rate, candidateRecorded ? (report.candidate.outcomes.failed ?? 0) / candidateRecorded : 0);
  assert.equal(report.control.delivery_rate, controlRecorded ? ((report.control.outcomes.delivered ?? 0) + (report.control.outcomes.pr_opened ?? 0)) / controlRecorded : 0);
  assert.equal(report.candidate.delivery_rate, candidateRecorded ? ((report.candidate.outcomes.delivered ?? 0) + (report.candidate.outcomes.pr_opened ?? 0)) / candidateRecorded : 0);

  const assignments = listEvalCohortAssignments(store, created.id, {});
  assert.equal(assignments.total, 4);
  assert.equal(listEvalCohortAssignments(store, created.id, { arm: 'candidate' }).total, report.candidate.assignments);
});

test('a role bundle can run a different immutable version of one library skill', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const skill = seed(store);
  const config = {
    schema: 2,
    revision: 1,
    skills: [{
      id: 'bundle-1', revision: 1, content_hash: 'bundle-hash',
      source: { type: 'library', items: [{ skill_id: skill.id, version: 1 }] },
      files: [],
    }],
  };
  const definition = { skill_bundle_refs: [{ id: 'bundle-1', revision: 1, content_hash: 'bundle-hash' }] };

  const control = resolveRoleBoundBundles(store, 'repo-1', config, definition);
  assert.equal(control.length, 1);
  assert.match(control[0].files.find(file => file.path.endsWith('SKILL.md')).content, /Report every defect\./);

  const candidate = resolveRoleBoundBundles(store, 'repo-1', config, definition, { [skill.id]: 2 });
  assert.equal(candidate.length, 1);
  assert.match(candidate[0].files.find(file => file.path.endsWith('SKILL.md')).content, /Report every defect and its impact\./);
});

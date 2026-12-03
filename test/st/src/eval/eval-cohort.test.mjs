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
import { storeExecutionConfig } from '../../../../dist/storage/execution-configs.js';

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

function roleConfig(skills, { version = 1, includeDev = false } = {}) {
  const items = (Array.isArray(skills) ? skills : [skills]).map(skill => ({ skill_id: skill.id, version }));
  return {
    schema: 2, revision: 1, enabled: true,
    controller: { role: 'manager', entries: { development: true, request: true, review: true, actions: true } },
    roles: [
      { role_id: 'manager', kind: 'controller', enabled: true, name: 'Manager', responsibility: 'Manage', persona_prompt: 'Manage.', skill_bundle_refs: [] },
      ...(includeDev ? [{ role_id: 'dev', kind: 'writer', enabled: true, name: 'Dev', responsibility: 'Build', persona_prompt: 'Build.', skill_bundle_refs: [] }] : []),
      {
        role_id: 'reviewer', kind: 'observer', enabled: true, name: 'Reviewer', responsibility: 'Review', persona_prompt: 'Review.',
        skill_bundle_refs: [{ id: 'bundle-1', revision: 1, content_hash: 'bundle-hash' }],
      },
    ],
    skills: [{
      id: 'bundle-1', revision: 1, content_hash: 'bundle-hash',
      source: { type: 'library', items }, files: [],
    }],
  };
}

function seedRoles(store, skills, options = {}) {
  store.run('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)', 'roles:repo-1', JSON.stringify(roleConfig(skills, options)));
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
  seedRoles(store, skill, { includeDev: true });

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
  const writeConfig = items => store.run('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)', 'roles:repo-1', JSON.stringify({
    schema: 2, revision: 1, enabled: true,
    controller: { role: 'manager', entries: { development: true, request: true, review: true, actions: true } },
    roles: [{ role_id: 'reviewer', kind: 'observer', enabled: true, name: 'Reviewer', responsibility: 'Review', persona_prompt: 'Review.', skill_bundle_refs: [{ id: 'bundle-1', revision: 1, content_hash: 'bundle-hash' }] }],
    skills: [{ id: 'bundle-1', revision: 1, content_hash: 'bundle-hash', source: { type: 'library', items } }],
  }));
  writeConfig([{ skill_id: 'another-skill', version: 1 }]);
  assert.throws(() => cohort(store, skill), /eval_cohort_skill_not_bound/);

  writeConfig([{ skill_id: skill.id, version: 2 }]);
  assert.throws(() => cohort(store, skill), /eval_cohort_control_mismatch/);

  writeConfig([{ skill_id: skill.id, version: 1 }]);
  assert.equal(cohort(store, skill).control_version, 1);
});

test('a project that follows the defaults has no binding for a console skill', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const skill = seed(store);
  // No roles:<repo> row at all: the default reviewer bundle contains only builtin skills.
  assert.throws(() => cohort(store, skill), /eval_cohort_skill_not_bound/);
});

test('an unknown role is rejected instead of defaulting to read-only', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const skill = seed(store);
  seedRoles(store, skill);
  assert.throws(() => cohort(store, skill, { role: 'ghost' }), /eval_cohort_role_unknown/);
});

test('a second active cohort for the same role is rejected even for another skill', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const skill = seed(store);
  const other = createConsoleSkill(store, 'repo-1', {
    slug: 'other-triage',
    files: [{ path: 'SKILL.md', content: skillMd('# Other\n\nSecond checklist.') }],
  }, 'admin').skill;
  updateConsoleSkill(store, 'repo-1', other.id, {
    expected_version: 1,
    files: [{ path: 'SKILL.md', content: skillMd('# Other\n\nSecond checklist, revised.') }],
  }, 'admin');
  seedRoles(store, [skill, other]);
  cohort(store, skill);
  assert.throws(() => cohort(store, other), /eval_cohort_conflict/);
});

test('a task frozen on another control version is not enrolled', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const skill = seed(store);
  seedRoles(store, skill);
  const created = cohort(store, skill);
  seedTask(store, 'task-1');
  // Seed through the real compressor so the test covers the `roles_ref` snapshot production writes.
  const frozen = version => storeExecutionConfig(store, 'repo-1', { roles: roleConfig(skill, { version }) }).snapshot;
  store.run(
    'INSERT INTO task_execution_configs(task_id,revision,snapshot,created_at) VALUES(?,?,?,?)',
    'task-1', 1, frozen(2), new Date().toISOString(),
  );
  const task = store.get("SELECT * FROM tasks WHERE id='task-1'");
  assert.equal(assignEvalCohort(store, task, 'reviewer'), null);
  assert.equal(evalCohortSkillOverrides(store, task, 'reviewer'), undefined);

  store.run("UPDATE task_execution_configs SET snapshot=? WHERE task_id='task-1'", frozen(1));
  const enrolled = assignEvalCohort(store, store.get("SELECT * FROM tasks WHERE id='task-1'"), 'reviewer');
  assert.equal(enrolled.cohort_id, created.id);
});

test('a task keeps its arm after the cohort stops, and new tasks stop enrolling', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const skill = seed(store);
  seedRoles(store, skill);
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
  seedRoles(store, skill);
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
  seedRoles(store, skill);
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

  // A saved project bundle normally has a pinned revision row. Without the override guard, resolution would
  // replay these control bytes for the candidate arm too.
  const controlContent = skillMd('# Checklist\n\nReport every defect.');
  store.run(
    'INSERT INTO skill_bundle_revisions VALUES(?,?,?,?,?,?,?)',
    'repo-1', 'bundle-1', 1, JSON.stringify(config.skills[0].source),
    JSON.stringify([{ path: 'review-triage/SKILL.md', content: controlContent, sha256: 'stored-hash', bytes: controlContent.length }]),
    'bundle-hash', new Date().toISOString(),
  );

  const control = resolveRoleBoundBundles(store, 'repo-1', config, definition);
  assert.equal(control.length, 1);
  assert.match(control[0].files.find(file => file.path.endsWith('SKILL.md')).content, /Report every defect\./);

  const candidate = resolveRoleBoundBundles(store, 'repo-1', config, definition, { [skill.id]: 2 });
  assert.equal(candidate.length, 1);
  assert.match(candidate[0].files.find(file => file.path.endsWith('SKILL.md')).content, /Report every defect and its impact\./);
});

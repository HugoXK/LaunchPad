import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
import { createConsoleSkill } from '../../../../dist/roles/skill-library.js';
import { TaskError } from '../../../../dist/agent/common.js';
import { deleteProjectRecords } from '../../../../dist/projects/removal.js';
import { roleConfiguration } from '../../../../dist/roles/definition.js';
import { getEvalCohort } from '../../../../dist/eval/cohort.js';
import {
  authorEvalCandidate,
  getEvalAuthoringRun,
  listEvalAuthoringRuns,
} from '../../../../dist/eval/author.js';

const HEAD = 'a'.repeat(40);
const NOW = '2026-01-01T00:00:00.000Z';

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eval-author-'));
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

function seedRoles(store, skill) {
  const config = {
    schema: 2, revision: 1, enabled: true,
    controller: { role: 'manager', entries: { development: true, request: true, review: true, actions: true } },
    roles: [
      { role_id: 'manager', kind: 'controller', enabled: true, name: 'Manager', responsibility: 'Manage', persona_prompt: 'Manage.', skill_bundle_refs: [] },
      { role_id: 'reviewer', kind: 'observer', enabled: true, name: 'Reviewer', responsibility: 'Review', persona_prompt: 'Review.', skill_bundle_refs: [{ id: 'bundle-1', revision: 1, content_hash: 'x' }] },
    ],
    skills: [{ id: 'bundle-1', revision: 1, content_hash: 'x', source: { type: 'library', items: [{ skill_id: skill.id, version: 1 }] }, files: [] }],
  };
  store.run('INSERT INTO settings(key,value) VALUES(?,?)', 'roles:repo-1', JSON.stringify(config));
}

let sequence = 0;
function seedReviewEpisode(store) {
  sequence += 1;
  const taskId = `task-${sequence}`;
  store.run(
    `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input,phase,attempt,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    taskId, 'repo-1', 'review.pr', 'succeeded', 'Review', 7, HEAD,
    '{"target":{"type":"pr","number":7}}', 'done', 1, NOW, NOW,
  );
  store.run(
    `INSERT INTO eval_experiences(id,task_id,repository_id,work,role,model,harness,subject_kind,subject_number,head_sha,
       outcome,status,error_code,artifacts,signals,evidence,started_at,ended_at,recorded_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    `exp-${sequence}`, taskId, 'repo-1', 'review', 'reviewer', 'local_config:pi@1.2.3', 'pi', 'pr', 7, HEAD,
    'delivered', 'completed', null, '{}',
    JSON.stringify({ attempts: 1, findings: 0, human_updates: 1, human_comments: 1, head_moves_after_review: 0 }),
    '[]', NOW, NOW, NOW,
  );
}

function fresh(t, { episodes = 2 } = {}) {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  const skill = createConsoleSkill(store, 'repo-1', {
    slug: 'review-triage',
    files: [{ path: 'SKILL.md', content: skillMd('# Checklist\n\nReport every defect.') }],
  }, 'admin').skill;
  seedRoles(store, skill);
  for (let index = 0; index < episodes; index += 1) seedReviewEpisode(store);
  return { store, skill };
}

function answer(body = 'Require a finding whenever a human raised a concern.') {
  return JSON.stringify({
    rationale: 'Make missed human activity a first-class finding.',
    files: [{ path: 'SKILL.md', content: skillMd('# Checklist\n\n' + body) }],
  });
}

const input = skills => ({
  repository_id: 'repo-1',
  skill_id: skills.id,
  work: 'review',
  role: 'reviewer',
  signature: 'review_missed_human_activity',
  start_cohort: true,
  traffic_bps: 1_000,
});

test('an authored rewrite creates a new immutable version and an active cohort atomically', async t => {
  const { store, skill } = fresh(t);
  let prompt = null;
  const result = await authorEvalCandidate(store, input(skill), 'admin', {
    complete: async messages => {
      prompt = messages;
      return { text: answer(), model_id: 'model-1', model_name: 'test-model' };
    },
  });

  assert.equal(result.run.status, 'succeeded');
  assert.equal(result.run.parent_version, 1);
  assert.equal(result.run.candidate_version, 2);
  assert.equal(result.run.model_id, 'model-1');
  assert.equal(result.run.model_name, 'test-model');
  assert.ok(result.run.cohort_id);
  assert.equal(result.run.files.length, 1);
  assert.match(result.run.rationale, /missed human activity/);

  const version = store.get('SELECT files FROM skill_versions WHERE skill_id=? AND version=2', skill.id);
  assert.match(JSON.parse(version.files)[0].content, /Require a finding/);
  assert.equal(store.get('SELECT latest_version FROM skills WHERE id=?', skill.id).latest_version, 2);

  const cohort = getEvalCohort(store, result.run.cohort_id);
  assert.equal(cohort.status, 'active');
  assert.equal(cohort.control_version, 1);
  assert.equal(cohort.candidate_version, 2);
  assert.equal(cohort.traffic_bps, 1_000);

  // Authoring produces a candidate; it never rebinds the live role by itself.
  const reviewer = roleConfiguration(store, 'repo-1').roles.find(role => role.role_id === 'reviewer');
  assert.equal(reviewer.skill_bundle_refs[0].id, 'bundle-1');
  assert.equal(roleConfiguration(store, 'repo-1').skills.find(bundle => bundle.id === 'bundle-1').source.items[0].version, 1);

  const messages = JSON.parse(prompt[1].content);
  assert.equal(messages.cluster.signature, 'review_missed_human_activity');
  assert.equal(messages.cluster.episodes, 2);
  assert.equal(messages.skill.files[0].path, 'SKILL.md');
  assert.equal(listEvalAuthoringRuns(store, { repositoryId: 'repo-1' }).total, 1);
  assert.equal(getEvalAuthoringRun(store, result.run.id).id, result.run.id);
});

test('an out-of-contract rewrite fails the run and leaves the skill untouched', async t => {
  const { store, skill } = fresh(t);
  await assert.rejects(() => authorEvalCandidate(store, input(skill), 'admin', {
    complete: async () => JSON.stringify({
      rationale: 'Add a helper file.',
      files: [{ path: 'SKILL.md', content: skillMd('# Changed') }, { path: 'helper.md', content: 'x' }],
    }),
  }), /eval_author_paths_changed/);

  assert.equal(store.get('SELECT latest_version FROM skills WHERE id=?', skill.id).latest_version, 1);
  const run = listEvalAuthoringRuns(store, { repositoryId: 'repo-1' }).runs[0];
  assert.equal(run.status, 'failed');
  assert.equal(run.error_code, 'eval_author_paths_changed');
  assert.equal(run.candidate_version, null);
});

test('a no-op rewrite is recorded as no_change without a version', async t => {
  const { store, skill } = fresh(t);
  const files = JSON.parse(store.get('SELECT files FROM skill_versions WHERE skill_id=? AND version=1', skill.id).files)
    .map(file => ({ path: file.path, content: file.content }));
  const result = await authorEvalCandidate(store, input(skill), 'admin', {
    complete: async () => JSON.stringify({ rationale: 'No change.', files }),
  });
  assert.equal(result.run.status, 'no_change');
  assert.equal(result.run.candidate_version, null);
  assert.equal(result.cohort, null);
  assert.equal(store.get('SELECT latest_version FROM skills WHERE id=?', skill.id).latest_version, 1);
  assert.equal(listEvalAuthoringRuns(store, { repositoryId: 'repo-1' }).runs[0].status, 'no_change');
});

test('a model failure is recorded without a version', async t => {
  const { store, skill } = fresh(t);
  await assert.rejects(() => authorEvalCandidate(store, input(skill), 'admin', {
    complete: async () => { throw new Error('provider down'); },
  }), /provider down/);
  const run = listEvalAuthoringRuns(store, { repositoryId: 'repo-1' }).runs[0];
  assert.equal(run.status, 'failed');
  assert.equal(run.error_code, 'eval_author_failed');
  assert.equal(store.get('SELECT latest_version FROM skills WHERE id=?', skill.id).latest_version, 1);
});

test('a task error keeps its own code in the run record', async t => {
  const { store, skill } = fresh(t);
  await assert.rejects(() => authorEvalCandidate(store, input(skill), 'admin', {
    complete: async () => { throw new TaskError('model_authentication_failed'); },
  }), /model_authentication_failed/);
  const run = listEvalAuthoringRuns(store, { repositoryId: 'repo-1' }).runs[0];
  assert.equal(run.status, 'failed');
  assert.equal(run.error_code, 'model_authentication_failed');
});

test('a skill too large to rewrite is rejected before any model call', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  const skill = createConsoleSkill(store, 'repo-1', {
    slug: 'big-skill',
    files: [{ path: 'SKILL.md', content: skillMd('x'.repeat(49 * 1024)) }],
  }, 'admin').skill;
  seedRoles(store, skill);
  seedReviewEpisode(store);
  let calls = 0;
  await assert.rejects(() => authorEvalCandidate(store, input(skill), 'admin', {
    complete: async () => { calls += 1; return answer(); },
  }), /eval_author_skill_too_large/);
  assert.equal(calls, 0);
  assert.equal(store.get('SELECT latest_version FROM skills WHERE id=?', skill.id).latest_version, 1);
});

test('deleting a repository removes its authoring runs', async t => {
  const { store, skill } = fresh(t);
  await authorEvalCandidate(store, input(skill), 'admin', {
    complete: async () => answer(),
  });
  assert.equal(store.get('SELECT count(*) n FROM eval_authoring_runs').n, 1);
  deleteProjectRecords(store, 'repo-1');
  assert.equal(store.get('SELECT count(*) n FROM eval_authoring_runs').n, 0);
});

test('a cohort rejection rolls the new version back with the run', async t => {
  const { store, skill } = fresh(t);
  const raw = JSON.parse(store.get("SELECT value FROM settings WHERE key='roles:repo-1'").value);
  raw.roles.find(role => role.role_id === 'reviewer').kind = 'writer';
  store.run("UPDATE settings SET value=? WHERE key='roles:repo-1'", JSON.stringify(raw));

  await assert.rejects(() => authorEvalCandidate(store, input(skill), 'admin', {
    complete: async () => answer(),
  }), /eval_cohort_role_not_read_only/);

  assert.equal(store.get('SELECT latest_version FROM skills WHERE id=?', skill.id).latest_version, 1);
  assert.equal(store.get('SELECT count(*) n FROM skill_versions WHERE skill_id=?', skill.id).n, 1);
  const run = listEvalAuthoringRuns(store, { repositoryId: 'repo-1' }).runs[0];
  assert.equal(run.status, 'failed');
  assert.equal(run.candidate_version, null);
});

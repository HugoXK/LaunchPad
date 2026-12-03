import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
import { recordEvalExperience } from '../../../../dist/eval/experience.js';
import { diagnoseEvalExperiences } from '../../../../dist/eval/diagnose.js';

const HEAD = 'a'.repeat(40);

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eval-diagnosis-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'control.sqlite');
}

function seed(store) {
  const now = '2026-01-01T00:00:00.000Z';
  store.run("INSERT INTO accounts(id,name,type,credentials,created_at) VALUES(?,?,?,'{}',?)", 'acct-1', 'acct', 'github_app', now);
  store.run('INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', 'repo-1', 'owner/repo-1', 'owner-1', 'acct-1');
}

function seedTask(store, id, options = {}) {
  const status = options.status ?? 'succeeded';
  store.run(
    `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input,phase,attempt,error_code,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, 'repo-1', options.kind ?? 'review.pr', status, 'Review', options.number ?? 7, HEAD,
    '{"target":{"type":"pr","number":7}}', 'done', 1, options.error_code ?? null,
    options.at ?? '2026-01-01T00:00:00.000Z', options.at ?? '2026-01-01T00:00:00.000Z',
  );
  store.run(
    `INSERT INTO task_runs(id,task_id,kind,attempt,revision,role,role_version,harness,harness_version,run_context,
       started_at,ended_at,status,context_snapshot,config_snapshot)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id + '-reviewer', id, 'execution', 1, 1, 'reviewer', 'reviewer@4', 'pi', '1.2.3',
    JSON.stringify({ role_revision: 'reviewer@4:config:7', skill_revisions: ['review-triage@2:deadbeef'], harness_revision: 'pi@1.2.3', model_revision: 'local_config:pi@1.2.3', policy_revision: 'cap@2' }),
    options.at ?? '2026-01-01T00:00:00.000Z', options.at ?? '2026-01-01T00:01:00.000Z', 'completed', '{}', '{}',
  );
}

function seedReviewResult(store, taskId, findings = 0) {
  const result = {
    summary: findings ? 'Problems found.' : 'Looks clean.',
    findings: Array.from({ length: findings }, (_, index) => ({ format: 'inline', body: 'issue ' + index })),
    resolved_comments: [],
  };
  store.run("INSERT INTO task_history(task_id,type,data,created_at) VALUES(?,?,?,?)", taskId, 'role_result', JSON.stringify({ role: 'reviewer', result }), '2026-01-01T00:01:00.000Z');
}

function seedHumanComment(store, taskId, login = 'alice') {
  store.run('INSERT INTO review_updates(task_id,event_key,data) VALUES(?,?,?)', taskId, 'c-' + taskId, JSON.stringify({
    reason: 'issue_comment',
    comment: { user: { login }, created_at: '2026-01-01T00:02:00.000Z', body: 'agreed' },
    at: '2026-01-01T00:02:00.000Z',
  }));
}

test('clusters group review failures by role and keep artifact attribution', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seed(store);
  for (const id of ['task-1', 'task-2']) {
    seedTask(store, id);
    seedReviewResult(store, id, 2);
    recordEvalExperience(store, id);
  }
  seedTask(store, 'task-3');
  seedReviewResult(store, 'task-3', 0);
  seedHumanComment(store, 'task-3');
  recordEvalExperience(store, 'task-3');
  seedTask(store, 'task-4', { kind: 'development.issue', status: 'failed', error_code: 'acceptance_failed' });
  recordEvalExperience(store, 'task-4');

  const report = diagnoseEvalExperiences(store, { repositoryId: 'repo-1' });
  assert.equal(report.scanned, 4);
  assert.equal(report.failures, 4);
  assert.equal(report.truncated, false);
  const bySignature = Object.fromEntries(report.clusters.map(cluster => [cluster.signature, cluster]));

  assert.equal(bySignature.review_findings_without_followup.episodes, 2);
  assert.equal(bySignature.review_findings_without_followup.role, 'reviewer');
  assert.deepEqual(bySignature.review_findings_without_followup.skills, [{ id: 'review-triage', revision: 2, episodes: 2 }]);
  assert.deepEqual(bySignature.review_findings_without_followup.models, [{ model: 'local_config:pi@1.2.3', episodes: 2 }]);
  assert.equal(bySignature.review_findings_without_followup.repositories, 1);
  assert.equal(bySignature.review_findings_without_followup.arms.none, 2);
  assert.equal(bySignature.review_findings_without_followup.examples.length, 2);

  assert.equal(bySignature.review_missed_human_activity.episodes, 1);
  assert.equal(bySignature['task_failed:acceptance_failed'].work, 'development');
  assert.equal(bySignature['task_failed:acceptance_failed'].examples[0].task_id, 'task-4');
});

test('diagnosis attributes failures to the cohort arm that produced them', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seed(store);
  store.run(
    `INSERT INTO eval_cohorts(id,repository_id,name,work,role,skill_id,control_version,candidate_version,candidate_content_hash,traffic_bps,status,rationale,created_at,created_by,updated_at)
     VALUES('cohort-1','repo-1','c','review','reviewer','review-triage',1,2,'hash',5000,'active',NULL,'2026-01-01T00:00:00.000Z','admin','2026-01-01T00:00:00.000Z')`,
  );
  for (const [id, arm] of [['task-c', 'candidate'], ['task-k', 'control']]) {
    seedTask(store, id);
    seedReviewResult(store, id, 1);
    recordEvalExperience(store, id);
    store.run(
      `INSERT INTO eval_cohort_assignments(id,cohort_id,task_id,repository_id,arm,unit,skill_id,applied_version,fallback_reason,created_at)
       VALUES(?,?,?,?,?,?,?,?,NULL,'2026-01-01T00:00:00.000Z')`,
      'a-' + id, 'cohort-1', id, 'repo-1', arm, id, 'review-triage', arm === 'candidate' ? 2 : 1,
    );
  }

  const report = diagnoseEvalExperiences(store, { repositoryId: 'repo-1' });
  const cluster = report.clusters.find(item => item.signature === 'review_findings_without_followup');
  assert.equal(cluster.episodes, 2);
  assert.equal(cluster.arms.candidate, 1);
  assert.equal(cluster.arms.control, 1);
  assert.equal(cluster.arms.none, 0);
});

test('filters, thresholds and scan limits stay explicit', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seed(store);
  for (let index = 0; index < 5; index += 1) {
    seedTask(store, 'task-' + index, { at: `2026-01-0${index + 1}T00:00:00.000Z` });
    seedReviewResult(store, 'task-' + index, 1);
    recordEvalExperience(store, 'task-' + index);
  }

  assert.equal(diagnoseEvalExperiences(store, { work: 'development' }).clusters.length, 0);
  assert.equal(diagnoseEvalExperiences(store, { role: 'dev' }).clusters.length, 0);
  assert.equal(diagnoseEvalExperiences(store, { minCount: 6 }).clusters.length, 0);
  const limited = diagnoseEvalExperiences(store, { scanLimit: 2 });
  assert.equal(limited.truncated, true);
  assert.equal(limited.scanned, 2);

  // A second failure signature gives the result limit something to truncate.
  seedTask(store, 'task-dev', { kind: 'development.issue', status: 'failed', number: 51, at: '2026-01-02T00:00:00.000Z' });
  recordEvalExperience(store, 'task-dev');
  assert.equal(diagnoseEvalExperiences(store).clusters.length, 2);
  assert.equal(diagnoseEvalExperiences(store, { limit: 1 }).clusters.length, 1);
});

test('role=unknown selects the missing-role cluster and an empty role is rejected', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seed(store);
  seedTask(store, 'task-1');
  store.run("DELETE FROM task_runs WHERE task_id='task-1'");
  seedReviewResult(store, 'task-1', 1);
  recordEvalExperience(store, 'task-1');

  const report = diagnoseEvalExperiences(store, { repositoryId: 'repo-1', role: 'unknown' });
  assert.equal(report.clusters.length, 1);
  assert.equal(report.clusters[0].role, null);
  assert.equal(report.clusters[0].key, 'review:unknown:review_findings_without_followup');
  assert.equal(diagnoseEvalExperiences(store, { repositoryId: 'repo-1', role: 'reviewer' }).clusters.length, 0);
  assert.throws(() => diagnoseEvalExperiences(store, { repositoryId: 'repo-1', role: '' }), /eval_invalid_role/);
});

test('time filters use episode end instead of ledger rewrite time', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seed(store);
  seedTask(store, 'old', { at: '2026-01-01T00:00:00.000Z' });
  seedReviewResult(store, 'old', 1);
  recordEvalExperience(store, 'old');
  seedTask(store, 'new', { at: '2026-02-01T00:00:00.000Z' });
  seedReviewResult(store, 'new', 1);
  recordEvalExperience(store, 'new');
  // Re-ingesting the old episode rewrites recorded_at but must not move the episode into a recent window.
  store.run("UPDATE eval_experiences SET recorded_at='2026-03-01T00:00:00.000Z' WHERE task_id='old'");

  const recent = diagnoseEvalExperiences(store, { repositoryId: 'repo-1', since: '2026-01-15T00:00:00.000Z' });
  assert.equal(recent.clusters[0].episodes, 1);
  assert.equal(recent.clusters[0].first_seen, '2026-02-01T00:00:00.000Z');
  const early = diagnoseEvalExperiences(store, { repositoryId: 'repo-1', until: '2026-01-15T00:00:00.000Z' });
  assert.equal(early.clusters[0].episodes, 1);
  assert.equal(early.clusters[0].last_seen, '2026-01-01T00:00:00.000Z');
});

test('a revision task that targets an existing bot PR is not reported as missing a PR', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seed(store);
  store.run(
    "INSERT INTO bot_pr_states(repository_id,number,state,merged,updated_at) VALUES('repo-1',12,'open',0,'2026-01-01T00:00:00.000Z')",
  );
  store.run(
    `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input,phase,attempt,created_at,updated_at)
     VALUES('revision-1','repo-1','task.request','succeeded','Revise',12,?,?,'done',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:01:00.000Z')`,
    HEAD, JSON.stringify({ target: { type: 'pr', number: 12 } }),
  );
  store.run(
    "INSERT INTO task_records(task_id,contract) VALUES('revision-1',?) ON CONFLICT(task_id) DO UPDATE SET contract=excluded.contract",
    JSON.stringify({ endpoint: 'reviewable_pull_request' }),
  );
  recordEvalExperience(store, 'revision-1');

  const report = diagnoseEvalExperiences(store, { repositoryId: 'repo-1' });
  assert.equal(report.failures, 0);
  assert.ok(!report.clusters.some(cluster => cluster.signature === 'development_no_pull_request'));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
import {
  evalExperienceSummary,
  getEvalExperience,
  listEvalExperiences,
  recordEvalExperience,
  sweepEvalExperiences,
} from '../../../../dist/eval/experience.js';
import { insertReviewUpdate } from '../../../../dist/storage/dispatch-payloads.js';

const HEAD = 'a'.repeat(40);

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eval-experience-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'control.sqlite');
}

function seedRepository(store) {
  const now = new Date().toISOString();
  store.run("INSERT INTO accounts(id,name,type,credentials,created_at) VALUES(?,?,?,'{}',?)", 'acct-1', 'acct', 'github_app', now);
  store.run('INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', 'repo-1', 'owner/repo-1', 'owner-1', 'acct-1');
  store.run('INSERT INTO github_actors(account_id,actor_id,login,updated_at) VALUES(?,?,?,?)', 'acct-1', '1', 'bot', now);
}

function seedTask(store, overrides = {}) {
  const now = '2026-01-01T00:00:00.000Z';
  const task = {
    id: 'task-1', kind: 'review.pr', status: 'succeeded', phase: 'done', attempt: 1,
    object_number: 7, head_sha: HEAD, summary: 'Review PR 7', error_code: null,
    input: JSON.stringify({ target: { type: 'pr', number: 7 } }),
    created_at: now, updated_at: now,
    ...overrides,
  };
  store.run(
    `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input,phase,attempt,error_code,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    task.id, 'repo-1', task.kind, task.status, task.summary, task.object_number, task.head_sha,
    task.input, task.phase, task.attempt, task.error_code, task.created_at, task.updated_at,
  );
  return task;
}

function seedRuns(store, taskId = 'task-1') {
  const context = {
    role_revision: 'reviewer@4:config:7',
    skill_revisions: ['skill-1@3:deadbeef'],
    harness_revision: 'pi@1.2.3',
    model_revision: 'local_config:pi@1.2.3',
    policy_revision: 'cap@2',
  };
  store.run(
    `INSERT INTO task_runs(id,task_id,kind,attempt,revision,role,role_version,harness,harness_version,run_context,
       started_at,ended_at,status,context_snapshot,config_snapshot)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    taskId + '-manager', taskId, 'execution', 1, 1, 'manager', 'manager@1', 'pi', '1.2.3', null,
    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:10.000Z', 'completed', '{}', '{}',
  );
  store.run(
    `INSERT INTO task_runs(id,task_id,kind,attempt,revision,role,role_version,harness,harness_version,run_context,
       started_at,ended_at,status,context_snapshot,config_snapshot)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    taskId + '-reviewer', taskId, 'execution', 1, 1, 'reviewer', 'reviewer@4', 'pi', '1.2.3', JSON.stringify(context),
    '2026-01-01T00:00:10.000Z', '2026-01-01T00:01:00.000Z', 'completed', '{}', '{}',
  );
}

function seedReviewEvidence(store, taskId = 'task-1') {
  const result = {
    summary: 'Two problems.',
    findings: [
      { format: 'inline', body: 'race', requires_human_decision: false },
      { format: 'discussion', body: 'missing test', requires_human_decision: true },
    ],
    resolved_comments: [101, 102],
  };
  store.run(
    "INSERT INTO task_history(task_id,type,data,created_at) VALUES(?,?,?,?)",
    taskId, 'role_result', JSON.stringify({ role: 'reviewer', result }), '2026-01-01T00:01:00.000Z',
  );
  const updates = [
    { event_key: 'u1', data: { reason: 'issue_comment', comment: { user: { login: 'alice' }, created_at: '2026-01-01T00:02:00.000Z', body: 'agreed' }, at: '2026-01-01T00:02:00.000Z' } },
    { event_key: 'u2', data: { reason: 'pull_request_review', review: { user: { login: 'alice' }, submitted_at: '2026-01-01T00:03:00.000Z', body: 'changes requested' }, at: '2026-01-01T00:03:00.000Z' } },
    { event_key: 'u3', data: { reason: 'pushed', actor: 'bot', after: 'b'.repeat(40), at: '2026-01-01T00:04:00.000Z' } },
  ];
  for (const update of updates) {
    store.run('INSERT INTO review_updates(task_id,event_key,data) VALUES(?,?,?)', taskId, update.event_key, JSON.stringify(update.data));
  }
  store.run('INSERT INTO review_objects(repository_id,kind,object_number,closed_at) VALUES(?,?,?,?)', 'repo-1', 'review.pr', 7, 123);
  store.run('INSERT INTO bot_pr_states(repository_id,number,state,draft,merged,updated_at) VALUES(?,?,?,?,?,?)', 'repo-1', 7, 'closed', 0, 1, '2026-01-01T00:05:00.000Z');
}

test('a review episode records its artifacts and review evidence', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  seedTask(store);
  seedRuns(store);
  seedReviewEvidence(store);

  const experience = recordEvalExperience(store, 'task-1', { actor: 'admin' });
  assert.equal(experience.work, 'review');
  assert.equal(experience.outcome, 'delivered');
  assert.equal(experience.status, 'succeeded');
  assert.equal(experience.role, 'reviewer');
  assert.equal(experience.model, 'local_config:pi@1.2.3');
  assert.equal(experience.harness, 'pi@1.2.3');
  assert.equal(experience.subject_kind, 'pull_request');
  assert.equal(experience.subject_number, 7);
  assert.equal(experience.head_sha, HEAD);
  assert.deepEqual(experience.artifacts.skills, [{ id: 'skill-1', revision: 3, content_hash: 'deadbeef' }]);
  assert.equal(experience.artifacts.role_revision, 'reviewer@4:config:7');
  assert.equal(experience.artifacts.policy_revision, 'cap@2');
  assert.deepEqual(experience.artifacts.runs.map(run => run.role), ['manager', 'reviewer']);

  assert.equal(experience.signals.findings, 2);
  assert.equal(experience.signals.inline_findings, 1);
  assert.equal(experience.signals.discussion_findings, 1);
  assert.equal(experience.signals.human_decisions, 1);
  assert.equal(experience.signals.resolved_comments, 2);
  assert.equal(experience.signals.human_updates, 2);
  assert.equal(experience.signals.human_comments, 1);
  assert.equal(experience.signals.human_reviews, 1);
  assert.equal(experience.signals.head_moves_after_review, 1);
  assert.equal(experience.signals.subject_closed, true);
  assert.equal(experience.signals.subject_merged, true);
  assert.ok(experience.evidence.includes('task_runs:task-1-reviewer'));
  assert.ok(experience.evidence.some(ref => ref.startsWith('task_history:')));
  assert.ok(experience.evidence.some(ref => ref.startsWith('review_updates:')));
});

test('re-recording a task updates the same episode instead of appending', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  seedTask(store);
  seedRuns(store);

  const first = recordEvalExperience(store, 'task-1');
  store.run("UPDATE tasks SET status='failed',error_code='acceptance_failed',updated_at=? WHERE id='task-1'", '2026-01-02T00:00:00.000Z');
  const second = recordEvalExperience(store, 'task-1');

  assert.equal(second.id, first.id);
  assert.equal(second.outcome, 'failed');
  assert.equal(second.error_code, 'acceptance_failed');
  assert.equal(store.get("SELECT count(*) n FROM eval_experiences WHERE task_id='task-1'").n, 1);
  assert.equal(getEvalExperience(store, first.id).status, 'failed');
});

test('the sweeper materialises terminal tasks once and leaves running ones alone', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  seedTask(store);
  seedTask(store, { id: 'task-2', kind: 'review.issue', status: 'running', object_number: 8, head_sha: null });
  seedRuns(store);

  const first = sweepEvalExperiences(store, { limit: 10 });
  assert.equal(first.recorded, 1);
  assert.equal(first.has_more, false);
  assert.equal(listEvalExperiences(store, {}).total, 1);

  const second = sweepEvalExperiences(store, { limit: 10 });
  assert.equal(second.recorded, 0);
  assert.equal(listEvalExperiences(store, {}).total, 1);
});

test('the summary groups episodes by outcome, work, role and model', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  seedTask(store);
  seedRuns(store);
  seedTask(store, { id: 'task-2', kind: 'development.issue', status: 'failed', error_code: 'acceptance_no_progress', object_number: 9 });
  seedRuns(store, 'task-2');
  recordEvalExperience(store, 'task-1');
  recordEvalExperience(store, 'task-2');

  const summary = evalExperienceSummary(store, { repositoryId: 'repo-1' });
  assert.equal(summary.total, 2);
  assert.equal(summary.by_outcome.delivered, 1);
  assert.equal(summary.by_outcome.failed, 1);
  assert.equal(summary.by_work.review, 1);
  assert.equal(summary.by_work.development, 1);
  assert.equal(summary.by_role.find(item => item.role === 'reviewer').total, 2);
  assert.equal(summary.by_error.find(item => item.error_code === 'acceptance_no_progress').total, 1);
  assert.equal(summary.by_model.find(item => item.model === 'local_config:pi@1.2.3').delivered, 1);
});

test('list filters cannot smuggle an unknown work or outcome', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  seedTask(store);
  seedRuns(store);
  recordEvalExperience(store, 'task-1');

  assert.equal(listEvalExperiences(store, { work: 'review' }).total, 1);
  assert.equal(listEvalExperiences(store, { outcome: 'failed' }).total, 0);
  assert.throws(() => recordEvalExperience(store, 'missing-task'), /task_not_found/);
});

test('an object with no merge/state source records unknown, not an observed false', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  seedTask(store, {
    kind: 'review.pr', object_number: 12, head_sha: HEAD,
    input: JSON.stringify({ target: { type: 'pr', number: 12 } }),
  });
  seedRuns(store);
  store.run('INSERT INTO task_history(task_id,type,data,created_at) VALUES(?,?,?,?)', 'task-1', 'role_result',
    JSON.stringify({ role: 'reviewer', result: { summary: 'ok', findings: [], resolved_comments: [] } }), '2026-01-01T00:01:00.000Z');
  store.run('INSERT INTO review_objects(repository_id,kind,object_number,closed_at) VALUES(?,?,?,?)', 'repo-1', 'review.pr', 12, null);

  const experience = recordEvalExperience(store, 'task-1');
  assert.equal(experience.signals.subject_merged, false);
  assert.equal(experience.signals.subject_merge_known, false);
  assert.equal(experience.signals.subject_closed, false);

  seedTask(store, {
    id: 'task-2', kind: 'development.issue', object_number: 20,
    input: JSON.stringify({ bot_pr: { number: 21 } }),
  });
  seedRuns(store, 'task-2');
  const development = recordEvalExperience(store, 'task-2');
  assert.equal(development.signals.merged, false);
  assert.equal(development.signals.merged_known, false);
});

test('a generic review task resolves an Issue target instead of assuming a PR', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  seedTask(store, {
    kind: 'task.request', object_number: 30, head_sha: null,
    input: JSON.stringify({ target: { type: 'issue', number: 30 } }),
  });
  store.run("UPDATE task_records SET contract=json_set(contract,'$.endpoint','review') WHERE task_id='task-1'");
  seedRuns(store);
  store.run('INSERT INTO task_history(task_id,type,data,created_at) VALUES(?,?,?,?)', 'task-1', 'role_result',
    JSON.stringify({ role: 'reviewer', result: { summary: 'ok', findings: [], resolved_comments: [] } }), '2026-01-01T00:01:00.000Z');
  store.run('INSERT INTO review_objects(repository_id,kind,object_number,closed_at) VALUES(?,?,?,?)', 'repo-1', 'review.issue', 30, 123);

  const experience = recordEvalExperience(store, 'task-1');
  assert.equal(experience.work, 'review');
  assert.equal(experience.subject_kind, 'issue');
  assert.equal(experience.signals.subject_closed, true);
});

test('a revision round keeps the PR linkage from its input', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  seedTask(store, {
    kind: 'task.request', object_number: null, head_sha: HEAD,
    input: JSON.stringify({ bot_pr: { number: 41 }, target: { type: 'pr', number: 41 } }),
  });
  store.run("UPDATE task_records SET contract=json_set(contract,'$.endpoint','reviewable_pull_request') WHERE task_id='task-1'");
  seedRuns(store);
  store.run('INSERT INTO bot_pr_states(repository_id,number,state,draft,merged,updated_at) VALUES(?,?,?,?,?,?)', 'repo-1', 41, 'open', 0, 0, '2026-01-01T00:05:00.000Z');

  const experience = recordEvalExperience(store, 'task-1');
  assert.equal(experience.work, 'development');
  assert.equal(experience.subject_number, 41);
  assert.equal(experience.signals.pr_number, 41);
  assert.equal(experience.signals.pr_state, 'open');
  assert.equal(experience.signals.merged_known, true);
});

test('a development task follows its bot PR number, not the Issue number, when the PR merges', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  // The Issue is #51, but the bot opened PR #52 and that is the row that changes when it merges.
  seedTask(store, {
    kind: 'development.issue', object_number: 51,
    input: JSON.stringify({ bot_pr: { number: 52 } }),
  });
  seedRuns(store);
  store.run('INSERT INTO bot_pr_states(repository_id,number,state,draft,merged,updated_at) VALUES(?,?,?,?,?,?)', 'repo-1', 52, 'open', 0, 0, '2026-01-01T00:00:00.000Z');
  const first = recordEvalExperience(store, 'task-1');
  assert.equal(first.signals.pr_number, 52);
  assert.equal(first.signals.merged, false);

  store.run("UPDATE bot_pr_states SET merged=1,state='closed',updated_at=? WHERE repository_id='repo-1' AND number=52", '2099-01-02T00:00:00.000Z');
  const swept = sweepEvalExperiences(store, { limit: 10 });
  assert.equal(swept.recorded, 1);
  const rerecorded = getEvalExperience(store, first.id);
  assert.equal(rerecorded.signals.pr_number, 52);
  assert.equal(rerecorded.signals.merged, true);
});

test('a target-only review resolves the target number with no tasks.object_number', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  seedTask(store, {
    kind: 'task.request', object_number: null, head_sha: null,
    input: JSON.stringify({ target: { type: 'issue', number: 33 } }),
  });
  store.run("UPDATE task_records SET contract=json_set(contract,'$.endpoint','review') WHERE task_id='task-1'");
  seedRuns(store);
  store.run('INSERT INTO task_history(task_id,type,data,created_at) VALUES(?,?,?,?)', 'task-1', 'role_result',
    JSON.stringify({ role: 'reviewer', result: { summary: 'ok', findings: [], resolved_comments: [] } }), '2026-01-01T00:01:00.000Z');
  store.run('INSERT INTO review_objects(repository_id,kind,object_number,closed_at) VALUES(?,?,?,?)', 'repo-1', 'review.issue', 33, 456);

  const experience = recordEvalExperience(store, 'task-1');
  assert.equal(experience.subject_kind, 'issue');
  assert.equal(experience.subject_number, 33);
  assert.equal(experience.signals.subject_closed, true);
});

test('a later merge or head move re-records the same episode', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  seedTask(store, {
    kind: 'development.issue', object_number: 51,
    input: JSON.stringify({ bot_pr: { number: 51 } }),
  });
  seedRuns(store);
  store.run('INSERT INTO bot_pr_states(repository_id,number,state,draft,merged,updated_at) VALUES(?,?,?,?,?,?)', 'repo-1', 51, 'open', 0, 0, '2026-01-01T00:00:00.000Z');
  const first = recordEvalExperience(store, 'task-1');
  assert.equal(first.signals.merged, false);

  store.run("UPDATE bot_pr_states SET merged=1,state='closed',updated_at=? WHERE repository_id='repo-1' AND number=51", '2099-01-02T00:00:00.000Z');
  const swept = sweepEvalExperiences(store, { limit: 10 });
  assert.equal(swept.recorded, 1);
  assert.equal(getEvalExperience(store, first.id).signals.merged, true);
  assert.equal(store.get("SELECT count(*) n FROM eval_experiences WHERE task_id='task-1'").n, 1);
});

test('a review object closing later re-records the episode', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  seedTask(store);
  seedRuns(store);
  // The review subject is still open when the episode is first written.
  store.run('INSERT INTO review_objects(repository_id,kind,object_number,closed_at) VALUES(?,?,?,?)', 'repo-1', 'review.pr', 7, null);
  const first = recordEvalExperience(store, 'task-1');
  assert.equal(getEvalExperience(store, first.id).subject_number, 7);
  // Age the ledger row so a real closure is strictly newer than the first recording.
  store.run("UPDATE eval_experiences SET recorded_at='2026-01-01T00:00:00.000Z' WHERE id=?", first.id);

  // Closing the reviewed object does not bump `tasks.updated_at`; the sweeper has to notice it directly.
  // `review_objects.closed_at` is epoch milliseconds, while `recorded_at` is an ISO string.
  const closedAt = Date.now() - 1000;
  store.run('UPDATE review_objects SET closed_at=? WHERE repository_id=? AND object_number=7', closedAt, 'repo-1');
  const swept = sweepEvalExperiences(store, { limit: 10 });
  assert.equal(swept.recorded, 1);
  const updated = getEvalExperience(store, first.id);
  assert.equal(updated.signals.subject_closed, true);
  assert.equal(store.get("SELECT count(*) n FROM eval_experiences WHERE task_id='task-1'").n, 1);
  // The rewrite records a later time, so the same closure must not select the episode again.
  assert.equal(sweepEvalExperiences(store, { limit: 10 }).recorded, 0);
});

test('legacy ISO review closure text still converges after one sweep', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  seedTask(store);
  seedRuns(store);
  store.run('INSERT INTO review_objects(repository_id,kind,object_number,closed_at) VALUES(?,?,?,?)', 'repo-1', 'review.pr', 7, null);
  const first = recordEvalExperience(store, 'task-1');
  store.run("UPDATE eval_experiences SET recorded_at='2026-01-01T00:00:00.000Z' WHERE id=?", first.id);
  // Older rows wrote an ISO string into the INTEGER-declared column.
  store.run('UPDATE review_objects SET closed_at=? WHERE repository_id=? AND object_number=7',
    new Date(Date.now() - 1000).toISOString(), 'repo-1');
  assert.equal(sweepEvalExperiences(store, { limit: 10 }).recorded, 1);
  assert.equal(getEvalExperience(store, first.id).signals.subject_closed, true);
  assert.equal(sweepEvalExperiences(store, { limit: 10 }).recorded, 0);
});

test('a joined head move counts and platform coordination is not human activity', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  seedTask(store);
  seedRuns(store);
  const result = { summary: 'ok', findings: [], resolved_comments: [], reviewed_heads: [HEAD], reviewed_sha: HEAD };
  store.run('INSERT INTO task_history(task_id,type,data,created_at) VALUES(?,?,?,?)', 'task-1', 'role_result',
    JSON.stringify({ role: 'reviewer', result }), '2026-01-01T00:01:00.000Z');
  const updates = [
    { reason: 'supplemental_instruction', actor: 'role:manager', at: '2026-01-01T00:02:00.000Z' },
    { reason: 'pull_request_head_changed', previous_head: HEAD, current_head: 'c'.repeat(40), at: '2026-01-01T00:03:00.000Z' },
  ];
  for (const [index, data] of updates.entries()) {
    store.run('INSERT INTO review_updates(task_id,event_key,data) VALUES(?,?,?)', 'task-1', 'u' + index, JSON.stringify(data));
  }

  const experience = recordEvalExperience(store, 'task-1');
  assert.equal(experience.signals.human_updates, 0);
  assert.equal(experience.signals.head_moves_after_review, 1);
});

test('a large review update stored as a blob still counts as human activity', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  seedTask(store);
  seedRuns(store);
  // Bodies over 2 KiB are written as `{"$reviewBody": <blob>}`; reading the row as plain JSON loses
  // the actor/comment and would silently drop real human reviews.
  const body = 'details '.repeat(600);
  assert.ok(body.length > 2048);
  insertReviewUpdate(store, 'task-1', 'repo-1', 'u-large', {
    reason: 'issue_comment',
    comment: { user: { login: 'alice' }, created_at: '2026-01-01T00:02:00.000Z', body },
    at: '2026-01-01T00:02:00.000Z',
  });
  const experience = recordEvalExperience(store, 'task-1');
  assert.equal(experience.signals.human_updates, 1);
  assert.equal(experience.signals.human_comments, 1);
  assert.equal(experience.signals.latest_human_update_at, '2026-01-01T00:02:00.000Z');
});

test('windows filter on episode time, not on the day the row was recorded', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store);
  seedTask(store);
  seedRuns(store);
  recordEvalExperience(store, 'task-1');

  assert.equal(listEvalExperiences(store, { until: '2025-01-01T00:00:00.000Z' }).total, 0);
  assert.equal(listEvalExperiences(store, { since: '2026-02-01T00:00:00.000Z' }).total, 0);
  const inside = listEvalExperiences(store, { since: '2025-12-01T00:00:00.000Z', until: '2026-02-01T00:00:00.000Z' });
  assert.equal(inside.total, 1);
  const summary = evalExperienceSummary(store, { since: '2025-12-01T00:00:00.000Z', until: '2026-02-01T00:00:00.000Z' });
  assert.equal(summary.total, 1);
  assert.equal(summary.from, '2026-01-01T00:01:00.000Z');
});

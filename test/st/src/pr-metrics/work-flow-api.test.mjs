import test from 'node:test';
import assert from 'node:assert/strict';
import { oldSql } from '../../../../dist/db/old-sql.js';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { WORK_FLOW_DEFINITIONS_VERSION } from '../../../../dist/pr-metrics/work-flow.js';

test('Issue/PR flow API: auth, window validation, cross-project isolation, backfill state and UTC summaries', async (t) => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');
  await repository(admin, acc.id, '102');

  const pAdminPassword = testPassword();
  const pAdminRes = await admin('/api/users', 'POST', {
    username: 'flow101admin', password: pAdminPassword, repository_ids: ['101'],
  });
  assert.equal(pAdminRes.status, 201);
  const pAdmin = h.client();
  assert.equal((await pAdmin('/api/auth/login', 'POST', { username: 'flow101admin', password: pAdminPassword })).status, 200);
  const sql = oldSql(h.store.pg);
  const now = Date.now();
  const ago = (days, hours = 0) => new Date(now - days * 86_400_000 - hours * 3_600_000).toISOString();

  await sql.run(
    `INSERT INTO issue_lifecycle_metrics(repository_id, issue_number, title, state, author_login, created_at, closed_at, updated_at)
     VALUES('101', 1, 'OLD-OPEN', 'open', 'flow', ?, NULL, ?)`, ago(40), ago(1),
  );
  await sql.run(
    `INSERT INTO issue_lifecycle_metrics(repository_id, issue_number, title, state, author_login, created_at, closed_at, updated_at)
     VALUES('101', 2, 'CLOSED-IN-WINDOW', 'closed', 'flow', ?, ?, ?)`, ago(2), ago(1), ago(1),
  );
  await sql.run(
    `INSERT INTO issue_lifecycle_metrics(repository_id, issue_number, title, state, author_login, created_at, closed_at, updated_at)
     VALUES('101', 3, 'REOPENED-STALE-CLOSED', 'open', 'flow', ?, ?, ?)`, ago(3), ago(1), ago(1),
  );
  await sql.run(
    `INSERT INTO issue_lifecycle_metrics(repository_id, issue_number, title, state, author_login, created_at, updated_at)
     VALUES('102', 9, 'OTHER-REPO-ISSUE', 'open', 'other', ?, ?)`, ago(2), ago(1),
  );

  await sql.run(
    `INSERT INTO pr_lifecycle_metrics(repository_id, pr_number, title, state, is_draft, is_bot_pr, author_login,
       base_ref, head_ref, mergeable_state, created_at, merged_at, closed_at, updated_at)
     VALUES('101', 11, 'MERGED', 'merged', 0, 0, 'flow', 'main', 'feat/a', 'clean', ?, ?, ?, ?)`,
    ago(2), ago(1), ago(1), ago(1),
  );
  await sql.run(
    `INSERT INTO pr_lifecycle_metrics(repository_id, pr_number, title, state, is_draft, is_bot_pr, author_login,
       base_ref, head_ref, mergeable_state, created_at, closed_at, updated_at)
     VALUES('101', 12, 'CLOSED-UNMERGED', 'closed', 0, 0, 'flow', 'main', 'feat/b', 'clean', ?, ?, ?)`,
    ago(2), ago(1), ago(1),
  );
  await sql.run(
    `INSERT INTO pr_lifecycle_metrics(repository_id, pr_number, title, state, is_draft, is_bot_pr, author_login,
       base_ref, head_ref, mergeable_state, created_at, updated_at)
     VALUES('101', 13, 'OPEN', 'open', 0, 0, 'flow', 'main', 'feat/c', 'clean', ?, ?)`,
    ago(3), ago(1),
  );
  await sql.run(
    `INSERT INTO pr_lifecycle_metrics(repository_id, pr_number, title, state, is_draft, is_bot_pr, author_login,
       base_ref, head_ref, mergeable_state, created_at, merged_at, closed_at, updated_at)
     VALUES('102', 19, 'OTHER-REPO-PR', 'merged', 0, 0, 'other', 'main', 'feat/x', 'clean', ?, ?, ?, ?)`,
    ago(2), ago(1), ago(1), ago(1),
  );

  await sql.run(
    `INSERT INTO pr_metrics_backfill_jobs(repository_id, status, lookback_days, next_run_at, updated_at)
     VALUES('101', 'running', 180, 0, ?)`, ago(0),
  );
  await sql.run(
    `INSERT INTO pr_metrics_backfill_jobs(repository_id, status, lookback_days, next_run_at, updated_at)
     VALUES('102', 'completed', 180, 0, ?)`, ago(0),
  );

  assert.equal((await h.client()('/api/repositories/101/pr-metrics/issue-pr-flow')).status, 401);
  const res = await pAdmin('/api/repositories/101/pr-metrics/issue-pr-flow?window=7d');
  assert.equal(res.status, 200);
  assert.equal(res.value.repository_id, '101');
  assert.equal(res.value.definitions_version, WORK_FLOW_DEFINITIONS_VERSION);
  assert.equal(res.value.window, '7d');
  assert.equal(res.value.timezone, 'UTC');
  assert.equal(res.value.complete, false);
  assert.equal(res.value.backfill_status, 'running');
  assert.equal(res.value.issues.opened, 2);
  assert.equal(res.value.issues.closed, 1);
  assert.equal(res.value.issues.open, 2);
  assert.equal(res.value.issues.series.start.length, 10);
  assert.equal(res.value.issues.series.end.length, 10);
  assert.equal(res.value.issues.series.opened.length, 7);
  assert.equal(res.value.prs.opened, 3);
  assert.equal(res.value.prs.merged, 1);
  assert.equal(res.value.prs.closed_unmerged, 1);
  assert.equal(res.value.prs.open, 1);
  // Like public-board daily_trend, each series starts at its first created day; the 7d window caps at 7 days.
  assert.equal(res.value.prs.series.open.length, 4);
  const payload = JSON.stringify(res.value);
  for (const secret of ['OLD-OPEN', 'OTHER-REPO-ISSUE', 'OTHER-REPO-PR', 'MERGED']) assert.ok(!payload.includes(secret), secret);

  assert.equal((await pAdmin('/api/repositories/101/pr-metrics/issue-pr-flow?window=180d')).status, 400);
  assert.equal((await pAdmin('/api/repositories/101/pr-metrics/issue-pr-flow?window=all')).status, 200);
  assert.equal((await pAdmin('/api/repositories/102/pr-metrics/issue-pr-flow')).status, 403);

  const other = await admin('/api/repositories/102/pr-metrics/issue-pr-flow?window=all');
  assert.equal(other.status, 200);
  assert.equal(other.value.repository_id, '102');
  assert.equal(other.value.complete, true);
  assert.equal(other.value.backfill_status, 'completed');
  assert.equal(other.value.issues.opened, 1);
  assert.equal(other.value.prs.merged, 1);
});

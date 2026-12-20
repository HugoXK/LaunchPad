import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, pgPlan, pgStatements } from '../../../fixtures/store.mjs';
import { oldSql } from '../../../../dist/db/old-sql.js';
import { getRepositoryDeliverySnapshot, getRepositoryDeliveryTimeseries } from '../../../../dist/pr-metrics/snapshot.js';
import { computeDeliveryObservability } from '../../../../dist/pr-metrics/observability.js';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');

// Production: the delivery observability overview aggregates 2 repositories x 5000 PRs in under 200 ms P95.
// These are the reads whose shapes changed for that benchmark: every one must reach its aggregate index instead
// of scanning the metrics tables, and the additive 0067 indexes must be present after migration.
test('delivery aggregate reads use the 0067 indexes and never scan metrics tables', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 13));
  t.after(() => store.close());
  const db = oldSql(store.pg);
  await db.run(`INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','2026-01-01T00:00:00.000Z')`);
  await db.run(`INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','fixture/project-101','o','a')`);
  await db.run(
    `INSERT INTO pr_lifecycle_metrics(repository_id, pr_number, state, is_draft, head_sha, created_at, merged_at, updated_at)
     VALUES('101', 1, 'merged', 0, 'sha1', '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z')`,
  );
  await db.run(`INSERT INTO pr_lifecycle_files(repository_id, pr_number, path) VALUES('101', 1, 'src/a.ts')`);

  const indexes = (await db.all(`SELECT indexname FROM pg_indexes WHERE tablename IN ('pr_lifecycle_metrics','pr_lifecycle_files')`))
    .map(row => String(row.indexname));
  for (const name of [
    'pr_lifecycle_files_repo_pr', 'pr_metrics_repo_fix_forward', 'pr_metrics_repo_reverted_by',
    'pr_metrics_repo_created', 'pr_metrics_repo_closed_unmerged', 'pr_metrics_repo_ready',
    'pr_metrics_repo_merged', 'pr_metrics_repo_open',
  ]) assert.ok(indexes.includes(name), `missing index ${name}`);

  const fromIso = new Date(NOW - 30 * 86_400_000).toISOString();
  const toIso = new Date(NOW).toISOString();
  const { seen } = await pgStatements(store, async () => {
    await getRepositoryDeliveryTimeseries(store, '101', { window: '30d', nowMs: NOW });
    await getRepositoryDeliverySnapshot(store, '101', { window: '30d', nowMs: NOW });
    await computeDeliveryObservability(store, '101', { fromIso, toIso, nowMs: NOW });
  });
  const find = pattern => {
    const statement = seen.find(sql => pattern.test(sql));
    assert.ok(statement, `statement not captured: ${pattern}`);
    return statement;
  };
  const plan = statement => pgPlan(store, statement);

  const merged = await plan(find(/AS merged_count/));
  assert.doesNotMatch(merged, /Seq Scan on pr_lifecycle_metrics/, merged);
  assert.match(merged, /Index (?:Only )?Scan using pr_metrics_repo_(?:merged|created) on pr_lifecycle_metrics/, merged);

  const ttfr = await plan(find(/first_effective_feedback_at - COALESCE/));
  assert.doesNotMatch(ttfr, /Seq Scan on (pr_lifecycle_metrics|pr_lifecycle_events)/, ttfr);
  assert.match(ttfr, /Index (?:Only )?Scan using pr_metrics_repo_(?:created|ready|merged|closed_unmerged) on pr_lifecycle_metrics/, ttfr);

  const ci = await plan(find(/week_ci AS/));
  assert.doesNotMatch(ci, /Seq Scan on pr_gate_ci_runs/, ci);
  assert.match(ci, /Index (?:Only )?Scan using pr_gate_ci_repo_concluded on pr_gate_ci_runs/, ci);

  const rework = await plan(find(/WITH targets AS/));
  assert.doesNotMatch(rework, /Seq Scan on (pr_lifecycle_files|pr_outcome_attributions)/, rework);
  assert.match(rework, /Index (?:Only )?Scan using pr_lifecycle_files_repo_pr on pr_lifecycle_files/, rework);
  assert.match(rework, /Index (?:Only )?Scan using pr_outcomes_repo_active on pr_outcome_attributions/, rework);

  const hotspots = await plan(find(/f\.path, f\.pr_number, m\.created_at/));
  assert.doesNotMatch(hotspots, /Seq Scan on pr_lifecycle_files/, hotspots);
  assert.match(hotspots, /Index (?:Only )?Scan using pr_lifecycle_files_repo_pr on pr_lifecycle_files/, hotspots);

  const open = await plan(find(/FROM pr_lifecycle_metrics\s+WHERE repository_id=\$1 AND state='open'/s));
  assert.doesNotMatch(open, /Seq Scan on pr_lifecycle_metrics/, open);
  assert.match(open, /Index (?:Only )?Scan using pr_metrics_repo_open on pr_lifecycle_metrics/, open);

  const openEvents = await plan(find(/e\.pr_number, e\.event_type, e\.actor_github_id/));
  assert.doesNotMatch(openEvents, /Seq Scan on (pr_lifecycle_events|pr_lifecycle_metrics)/, openEvents);
  assert.match(openEvents, /Index (?:Only )?Scan using pr_events_repo_occurred on pr_lifecycle_events/, openEvents);

  const checks = await plan(find(/SELECT DISTINCT c\.head_sha/));
  assert.doesNotMatch(checks, /Seq Scan on (commit_checks|pr_lifecycle_metrics)/, checks);
  assert.match(checks, /Index (?:Only )?Scan using commit_checks_repo_head_sha on commit_checks/, checks);
  assert.match(checks, /Index (?:Only )?Scan using pr_metrics_repo_open on pr_lifecycle_metrics/, checks);

  const issues = await plan(find(/FROM issue_lifecycle_metrics\b[\s\S]*created_at >= \$\d/));
  assert.doesNotMatch(issues, /Seq Scan on issue_lifecycle_metrics/, issues);
  assert.match(issues, /Index (?:Only )?Scan using issue_metrics_repo_(?:open|created|closed)/, issues);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { managementFixture, query, command } from '../../../fixtures/management-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { auditAll } from '../../../fixtures/identity-copies.mjs';
import { ChannelServiceBindings } from '../../../../dist/channels/service-bindings.js';
import { ChannelEmployees } from '../../../../dist/channels/employees.js';

const project = { project_id: '101' };

async function projectRevision(client, id = '101') {
  return (await query(client, 'get_effective_config', { project_id: id })).value.revision;
}

test('management assistant previews, applies, cancels and audits independent delivery/ops dashboard layouts', async t => {
  const { h, admin, member } = await managementFixture(t);

  // Initial state: both dashboards default to an empty layout without creating public-board state.
  const initial = await query(admin, 'get_overview_dashboard', project, { dashboard: 'delivery' });
  assert.equal(initial.status, 201);
  assert.equal(initial.value.source, 'default');
  assert.equal(initial.value.saved_revision, 0);
  assert.match(initial.value.revision, /^[0-9a-f]{64}$/);
  assert.equal(initial.value.items.length, 0);
  assert.ok(initial.value.catalog.length >= 10);
  const initialApi = await admin('/api/repositories/101/overview-dashboards/delivery');
  assert.equal(initialApi.status, 200);
  assert.equal(initialApi.value.source, 'default');

  // Preview is a draft only: it returns catalog-resolved values/trends but changes nothing members see.
  const preview = await command(admin, 'overview_dashboard.preview', project, {
    dashboard: 'delivery',
    items: [
      { item_id: 'merged', metric_id: 'pr_merged' },
      { item_id: 'ttfr', metric_id: 'ttfr', chart_type: 'trend', title: 'TTFR 中位数', span: 'full' },
    ],
  }, 'od-preview-delivery');
  assert.equal(preview.value.state, 'succeeded', JSON.stringify(preview.value));
  const draft = preview.value.result;
  assert.match(draft.draft_id, /^od_/);
  assert.equal(draft.base_revision, 0);
  assert.equal(draft.can_apply, true);
  assert.equal(draft.preview.items.length, 2);
  assert.equal(draft.preview.items[0].display_value, '0');
  assert.equal(draft.preview.items[0].metric.unit, 'count');
  assert.equal(draft.preview.items[1].chart_type, 'trend');
  assert.ok(draft.preview.items[1].series.length >= 2);
  assert.equal((await admin('/api/repositories/101/overview-dashboards/delivery')).value.source, 'default');

  // Apply appends an immutable revision and makes the layout visible through the read-only console API.
  const applied = await command(admin, 'overview_dashboard.apply', project, { draft_id: draft.draft_id, change_note: '按交付效能分区' }, 'od-apply-delivery');
  assert.equal(applied.value.state, 'succeeded', JSON.stringify(applied.value));
  const saved = applied.value.result;
  assert.equal(saved.applied, true);
  assert.equal(saved.revision, 1);
  assert.equal(saved.document.items.length, 2);
  assert.equal(saved.document.items[1].title, 'TTFR 中位数');
  const after = await admin('/api/repositories/101/overview-dashboards/delivery?window=30d');
  assert.equal(after.status, 200);
  assert.equal(after.value.source, 'stored');
  assert.equal(after.value.revision, 1);
  assert.equal(after.value.items.length, 2);
  assert.equal(after.value.items[1].title, 'TTFR 中位数');
  assert.equal(after.value.items[0].metric.id, 'pr_merged');

  const history = await admin('/api/repositories/101/overview-dashboards/delivery/revisions');
  assert.equal(history.value.active_revision, 1);
  assert.equal(history.value.revisions.length, 1);
  assert.equal(history.value.revisions[0].change_note, '按交付效能分区');
  assert.ok(history.value.revisions[0].actor_id);
  assert.equal(history.value.revisions[0].item_count, 2);

  // The audit log records who changed what, and the public board settings are untouched.
  const audit = await h.store.pg.sql`SELECT action, resource_id, repository_id FROM audit WHERE action LIKE 'repository.overview_dashboard.%'`;
  assert.ok(audit.some(row => row.action === 'repository.overview_dashboard.updated' && row.resource_id === '101/delivery' && row.repository_id === '101'));
  const publicRows = await h.store.pg.sql`SELECT count(*)::int AS n FROM public_board_settings WHERE repository_id='101'`;
  assert.equal(Number(publicRows[0].n), 0);

  // Assistant edit operations work on the saved layout: add, move, remove; cancel leaves saved layout intact.
  const editPreview = await command(admin, 'overview_dashboard.preview', project, {
    dashboard: 'delivery',
    operations: [
      { action: 'add', metric_id: 'issue_opened', title: 'Issue 新增' },
      { action: 'move', item_id: 'merged', to_index: 1 },
      { action: 'remove', item_id: 'ttfr' },
    ],
  }, 'od-preview-edit');
  assert.equal(editPreview.value.state, 'succeeded', JSON.stringify(editPreview.value));
  assert.deepEqual(editPreview.value.result.preview.items.map(item => item.metric_id), ['pr_merged', 'issue_opened']);
  const cancelled = await command(admin, 'overview_dashboard.cancel', project, { draft_id: editPreview.value.result.draft_id }, 'od-cancel-edit');
  assert.equal(cancelled.value.state, 'succeeded');
  assert.equal(cancelled.value.result.cancelled, true);
  assert.equal(cancelled.value.result.dashboard, 'delivery');
  const cancelledAgain = await command(admin, 'overview_dashboard.cancel', project, { draft_id: editPreview.value.result.draft_id }, 'od-cancel-edit-again');
  assert.equal(cancelledAgain.value.state, 'succeeded', JSON.stringify(cancelledAgain.value));
  const applyCancelled = await command(admin, 'overview_dashboard.apply', project, { draft_id: editPreview.value.result.draft_id }, 'od-apply-cancelled');
  assert.equal(applyCancelled.value.state, 'failed');
  assert.equal(applyCancelled.value.result.error, 'overview_dashboard_draft_cancelled');
  assert.equal((await admin('/api/repositories/101/overview-dashboards/delivery')).value.revision, 1);

  // Ops is a sibling dashboard: preview warns about missing data sources and apply is blocked.
  const opsPreview = await command(admin, 'overview_dashboard.preview', project, {
    dashboard: 'ops',
    items: [{ metric_id: 'ops.availability', chart_type: 'trend' }],
  }, 'od-preview-ops-missing');
  assert.equal(opsPreview.value.state, 'succeeded', JSON.stringify(opsPreview.value));
  assert.equal(opsPreview.value.result.can_apply, false);
  assert.equal(opsPreview.value.result.warnings.length, 1);
  assert.equal(opsPreview.value.result.warnings[0].code, 'missing_data_source');
  assert.deepEqual(opsPreview.value.result.missing_sources.map(source => source.metric_id), ['ops.availability']);
  const blocked = await command(admin, 'overview_dashboard.apply', project, { draft_id: opsPreview.value.result.draft_id }, 'od-apply-ops-missing');
  assert.equal(blocked.value.state, 'failed');
  assert.equal(blocked.value.result.error, 'overview_dashboard_missing_sources');
  assert.equal(blocked.value.result.detail.missing_sources[0].metric_id, 'ops.availability');
  assert.equal((await admin('/api/repositories/101/overview-dashboards/ops')).value.source, 'default');

  // An empty ops layout can be saved independently and does not touch delivery.
  const opsEmpty = await command(admin, 'overview_dashboard.preview', project, { dashboard: 'ops', items: [] }, 'od-preview-ops-empty');
  assert.equal(opsEmpty.value.state, 'succeeded');
  const opsApplied = await command(admin, 'overview_dashboard.apply', project, { draft_id: opsEmpty.value.result.draft_id, change_note: '先保留空现网布局' }, 'od-apply-ops-empty');
  assert.equal(opsApplied.value.state, 'succeeded');
  assert.equal(opsApplied.value.result.revision, 1);
  const opsAfter = await admin('/api/repositories/101/overview-dashboards/ops');
  assert.equal(opsAfter.value.source, 'stored');
  assert.equal(opsAfter.value.revision, 1);
  assert.equal(opsAfter.value.items.length, 0);
  const deliveryAfter = await admin('/api/repositories/101/overview-dashboards/delivery');
  assert.equal(deliveryAfter.value.revision, 1);
  assert.equal(deliveryAfter.value.items.length, 2);

  // Stale preview conflicts after another apply; an applied draft cannot be cancelled.
  const stale = await command(admin, 'overview_dashboard.preview', project, {
    dashboard: 'delivery',
    items: [{ metric_id: 'pr_opened' }],
  }, 'od-preview-stale');
  const newer = await command(admin, 'overview_dashboard.preview', project, {
    dashboard: 'delivery',
    items: [{ metric_id: 'revert_rate', chart_type: 'trend' }],
  }, 'od-preview-newer');
  const newerApplied = await command(admin, 'overview_dashboard.apply', project, { draft_id: newer.value.result.draft_id, change_note: '改为回滚率' }, 'od-apply-newer');
  assert.equal(newerApplied.value.state, 'succeeded');
  const staleApply = await command(admin, 'overview_dashboard.apply', project, { draft_id: stale.value.result.draft_id }, 'od-apply-stale');
  assert.equal(staleApply.value.state, 'failed');
  assert.equal(staleApply.value.result.error, 'overview_dashboard_revision_conflict');
  assert.deepEqual(staleApply.value.result.detail, { current_revision: 2 });
  const cancelApplied = await command(admin, 'overview_dashboard.cancel', project, { draft_id: newer.value.result.draft_id }, 'od-cancel-applied');
  assert.equal(cancelApplied.value.state, 'failed');
  assert.equal(cancelApplied.value.result.error, 'overview_dashboard_draft_applied');
  const revisions = await query(admin, 'list_overview_dashboard_revisions', project, { dashboard: 'delivery' });
  assert.equal(revisions.value.revisions.length, 2);
  assert.equal(revisions.value.revisions[0].revision, 2);
  assert.equal(revisions.value.revisions[0].change_note, '改为回滚率');

  // Read-only members and group assistants are refused even if they can read the project.
  const reader = await member('dashboard-reader', { repository_ids: ['101'] });
  await seed(h.store, "UPDATE scoped_grants SET capabilities='[\"tasks.read\"]' WHERE principal_id=?", reader.id);
  assert.equal((await query(reader.client, 'get_overview_dashboard', project, { dashboard: 'delivery' })).status, 403);
  assert.equal((await command(reader.client, 'overview_dashboard.preview', project, { dashboard: 'delivery', items: [] })).status, 403);

  const bindings = new ChannelServiceBindings(h.store, new ChannelEmployees(h.store));
  for (const operation of ['get_overview_dashboard', 'overview_dashboard.preview', 'overview_dashboard.apply', 'overview_dashboard.cancel']) {
    await assert.rejects(() => bindings.checkOperation({}, operation, true), error => error.status === 403);
  }
  // Cross-project drafts are invisible to another project-scoped admin.
  const otherAdmin = await member('other-project-admin', { repository_ids: ['102'] });
  assert.equal((await query(otherAdmin.client, 'get_overview_dashboard', project, { dashboard: 'delivery' })).status, 403);
  const rev101 = await projectRevision(admin);
  const cross = await otherAdmin.client('/api/management/commands', 'POST', {
    operation: 'overview_dashboard.apply', target: project, arguments: { draft_id: stale.value.result.draft_id },
    expected_revision: rev101, idempotency_key: 'od-apply-cross', source_conversation: 'fixture', source_message: 'od-apply-cross',
  });
  assert.equal(cross.status, 403);
  const rows = await h.store.pg.sql`SELECT count(*)::int AS n FROM overview_dashboard_revisions`;
  assert.equal(Number(rows[0].n), 3);
});

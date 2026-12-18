import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OVERVIEW_DASHBOARD_METRICS,
  applyOverviewDashboardOperations,
  defaultOverviewDashboardDocument,
  normalizeOverviewDashboardDocument,
  overviewDashboardMetric,
  overviewDashboardMetrics,
  resolveOverviewDashboardDocument,
} from '../../../../dist/overview-dashboards/index.js';

test('catalog exposes delivery metrics from shared PR definitions and unavailable ops metrics with explicit reasons', () => {
  const delivery = overviewDashboardMetrics('delivery');
  const ops = overviewDashboardMetrics('ops');
  assert.ok(delivery.length >= 10);
  assert.ok(delivery.every(metric => metric.available && metric.delivery_metric_id === metric.id));
  assert.ok(delivery.some(metric => metric.id === 'pr_merged' && metric.chart_types.includes('trend') && metric.series_field === 'merged_count'));
  assert.ok(delivery.some(metric => metric.id === 'closed_unmerged_rate' && metric.chart_types.join() === 'stat'));
  assert.equal(ops.length, 4);
  assert.ok(ops.every(metric => !metric.available && metric.missing_reason && metric.delivery_metric_id === undefined));
  assert.equal(overviewDashboardMetric('delivery', 'ops.availability'), undefined, 'ops metrics must not be accepted by the delivery dashboard');
  assert.equal(overviewDashboardMetric('ops', 'pr_merged'), undefined, 'delivery metrics must not be accepted by the ops dashboard');
  assert.equal(new Set(OVERVIEW_DASHBOARD_METRICS.map(m => `${m.dashboard}:${m.id}`)).size, OVERVIEW_DASHBOARD_METRICS.length);
});

test('document normalization applies safe defaults and rejects unknown metrics, markup titles and invalid chart types', () => {
  const doc = normalizeOverviewDashboardDocument('delivery', [
    { metric_id: 'pr_merged' },
    { item_id: 'avg-ttfr', metric_id: 'ttfr', chart_type: 'trend', title: 'TTFR 中位数', span: 'full' },
  ]);
  assert.equal(doc.schema_version, 1);
  assert.equal(doc.dashboard, 'delivery');
  assert.deepEqual(doc.items[0], { item_id: 'w1', metric_id: 'pr_merged', chart_type: 'stat', title: 'PR 合入数', span: 'half' });
  assert.deepEqual(doc.items[1], { item_id: 'avg-ttfr', metric_id: 'ttfr', chart_type: 'trend', title: 'TTFR 中位数', span: 'full' });

  const bad = [
    [{ metric_id: 'unknown' }],
    [{ metric_id: 'ops.availability' }],
    [{ metric_id: 'pr_merged', title: '<img src=x onerror=alert(1)>' }],
    [{ metric_id: 'pr_merged', title: 'bad\nline' }],
    [{ metric_id: 'closed_unmerged_rate', chart_type: 'trend' }],
    [{ metric_id: 'pr_merged', span: 'wide' }],
    [{ metric_id: 'pr_merged', url: 'https://example.com' }],
    [{ item_id: 'same', metric_id: 'pr_merged' }, { item_id: 'same', metric_id: 'ttfr' }],
    Array.from({ length: 25 }, () => ({ metric_id: 'pr_merged' })),
  ];
  for (const items of bad) {
    assert.throws(() => normalizeOverviewDashboardDocument('delivery', items), error => error.code === 'overview_dashboard_invalid' && error.status === 400);
  }
  assert.deepEqual(defaultOverviewDashboardDocument('ops').items, []);
});

test('assistant operations add, remove, move and update charts against the saved layout', () => {
  const current = normalizeOverviewDashboardDocument('delivery', [
    { item_id: 'a', metric_id: 'pr_merged', title: '合入' },
    { item_id: 'b', metric_id: 'revert_rate', chart_type: 'trend', span: 'full' },
  ]);
  const updated = applyOverviewDashboardOperations('delivery', current, [
    { action: 'update', item_id: 'a', title: '默认分支合入数', span: 'full' },
    { action: 'add', metric_id: 'ttfr', chart_type: 'trend', title: 'TTFR', position: 1 },
    { action: 'move', item_id: 'b', to_index: 0 },
    { action: 'remove', item_id: 'a' },
  ]);
  assert.deepEqual(updated.items.map(item => item.item_id), ['b', 'w1']);
  assert.equal(updated.items[0].chart_type, 'trend');
  assert.equal(updated.items[1].metric_id, 'ttfr');
  assert.equal(updated.items[1].chart_type, 'trend');

  const removedAndAdded = applyOverviewDashboardOperations('delivery', updated, [
    { action: 'remove', item_id: 'w1' },
    { action: 'add', metric_id: 'pr_opened' },
  ]);
  assert.deepEqual(removedAndAdded.items.map(item => item.metric_id), ['revert_rate', 'pr_opened']);
  assert.equal(removedAndAdded.items[1].item_id, 'w1');

  for (const operations of [
    [{ action: 'remove', item_id: 'missing' }],
    [{ action: 'move', item_id: 'b', to_index: 9 }],
    [{ action: 'update', item_id: 'b', metric_id: 'pr_merged' }],
    [{ action: 'add', metric_id: 'pr_merged', title: '<b>bad</b>' }],
    [{ action: 'replace', item_id: 'b' }],
    [],
  ]) {
    assert.throws(() => applyOverviewDashboardOperations('delivery', current, operations), error => error.code === 'overview_dashboard_invalid');
  }
});

test('ops resolution reports missing data sources with warnings and blocks apply', async () => {
  const doc = normalizeOverviewDashboardDocument('ops', [
    { item_id: 'avail', metric_id: 'ops.availability', chart_type: 'trend' },
    { item_id: 'incidents', metric_id: 'ops.incident_count' },
  ]);
  const resolved = await resolveOverviewDashboardDocument({}, '101', 'ops', doc, { window: '30d', revision: 2, source: 'stored' });
  assert.equal(resolved.revision, 2);
  assert.equal(resolved.source, 'stored');
  assert.equal(resolved.can_apply, false);
  assert.equal(resolved.items.length, 2);
  for (const item of resolved.items) {
    assert.equal(item.available, false);
    assert.equal(item.display_value, '暂无数据源');
    assert.equal(item.value, null);
    assert.match(item.missing_reason, /暂无内部现网数据源/);
    assert.deepEqual(item.series, []);
  }
  assert.equal(resolved.warnings.length, 2);
  assert.ok(resolved.warnings.every(warning => warning.code === 'missing_data_source' && warning.message.includes('缺少数据源')));
  assert.deepEqual(resolved.missing_sources.map(source => source.metric_id), ['ops.availability', 'ops.incident_count']);
  assert.equal(resolved.catalog.length, 4);

  const empty = await resolveOverviewDashboardDocument({}, '101', 'ops', defaultOverviewDashboardDocument('ops'));
  assert.equal(empty.items.length, 0);
  assert.equal(empty.missing_sources.length, 0);
  assert.equal(empty.can_apply, true);
});

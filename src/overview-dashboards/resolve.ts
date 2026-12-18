import type { Store } from '../storage/database.js';
import { getRepositoryDeliverySnapshot, getRepositoryDeliveryTimeseries } from '../pr-metrics/snapshot.js';
import { observabilityMetricValue } from '../pr-metrics/observability.js';
import type { DeliveryWindow } from '../pr-metrics/types.js';
import {
  overviewDashboardMetrics,
  type OverviewDashboardDocument,
  type OverviewDashboardItem,
  type OverviewDashboardKind,
  type OverviewDashboardMetric,
} from './types.js';

export interface OverviewDashboardSeriesPoint {
  label: string;
  value: number | null;
}

export interface ResolvedOverviewDashboardItem extends OverviewDashboardItem {
  metric: OverviewDashboardMetric;
  available: boolean;
  missing_reason: string | null;
  value: number | null;
  display_value: string;
  samples: number | null;
  series: OverviewDashboardSeriesPoint[];
}

export interface OverviewDashboardMissingSource {
  item_id: string;
  metric_id: string;
  title: string;
  reason: string;
}

export interface OverviewDashboardResolution {
  repository_id: string;
  dashboard: OverviewDashboardKind;
  window: DeliveryWindow;
  revision: number;
  source: 'default' | 'stored';
  updated_at: string | null;
  updated_by: string | null;
  document: OverviewDashboardDocument;
  items: ResolvedOverviewDashboardItem[];
  warnings: Array<{ item_id: string; metric_id: string; code: 'missing_data_source'; message: string }>;
  missing_sources: OverviewDashboardMissingSource[];
  can_apply: boolean;
  catalog: OverviewDashboardMetric[];
}

function formatValue(kind: OverviewDashboardKind, unit: string, value: number | null, available: boolean, samples: number | null): string {
  if (!available) return '暂无数据源';
  if (value === null || !Number.isFinite(value)) {
    return samples === 0 ? '暂无数据' : '—';
  }
  if (unit === 'count') return String(Math.round(value));
  if (unit === 'pct') return `${value.toFixed(1)}%`;
  if (unit === 'hours') return `${value.toFixed(1)}h`;
  if (unit === 'rounds') return `${value.toFixed(1)} 轮`;
  if (unit === 'per_1k') return `${value.toFixed(1)}‰`;
  if (unit === 'ms') return `${value.toFixed(0)} ms`;
  if (unit === 'currency') return value.toFixed(2);
  return kind === 'delivery' ? String(Math.round(value * 10) / 10) : String(value);
}

/**
 * Resolves a dashboard document into display-ready widgets. Delivery widgets read the same internal
 * facts/definitions as the PR metrics dashboard (#42); ops widgets have no internal data source yet and
 * return explicit missing_source warnings instead of fabricated values.
 */
export async function resolveOverviewDashboardDocument(
  store: Store,
  repositoryId: string,
  dashboard: OverviewDashboardKind,
  document: OverviewDashboardDocument,
  options: { window?: DeliveryWindow; revision?: number; source?: 'default' | 'stored'; updated_at?: string | null; updated_by?: string | null } = {},
): Promise<OverviewDashboardResolution> {
  const window = options.window ?? '7d';
  let snapshot: Awaited<ReturnType<typeof getRepositoryDeliverySnapshot>> | null = null;
  let timeseries: Awaited<ReturnType<typeof getRepositoryDeliveryTimeseries>> | null = null;
  if (dashboard === 'delivery' && document.items.length) {
    [snapshot, timeseries] = await Promise.all([
      getRepositoryDeliverySnapshot(store, repositoryId, { window }),
      getRepositoryDeliveryTimeseries(store, repositoryId, { window: '180d' }),
    ]);
  }

  const items: ResolvedOverviewDashboardItem[] = document.items.map(item => {
    const metric = overviewDashboardMetrics(dashboard).find(m => m.id === item.metric_id)!;
    const available = metric.available;
    let value: number | null = null;
    let samples: number | null = null;
    let series: OverviewDashboardSeriesPoint[] = [];
    if (available && dashboard === 'delivery' && snapshot) {
      const metricId = metric.delivery_metric_id ?? metric.id;
      const resolved = observabilityMetricValue(snapshot.observability, metricId);
      value = resolved.value;
      samples = resolved.samples;
      if (item.chart_type === 'trend' && metric.series_field && timeseries) {
        const field = metric.series_field;
        series = timeseries.map(point => ({
          label: point.week_start,
          value: typeof point[field] === 'number' && Number.isFinite(point[field] as number) ? point[field] as number : null,
        }));
      }
    }
    return {
      ...item,
      metric,
      available,
      missing_reason: available ? null : (metric.missing_reason ?? '暂无内部数据源'),
      value,
      display_value: formatValue(dashboard, metric.unit, value, available, samples),
      samples,
      series,
    };
  });

  const missing = items.filter(item => !item.available);
  const missing_sources: OverviewDashboardMissingSource[] = missing.map(item => ({
    item_id: item.item_id,
    metric_id: item.metric_id,
    title: item.title,
    reason: item.missing_reason ?? '暂无内部数据源',
  }));
  return {
    repository_id: repositoryId,
    dashboard,
    window,
    revision: options.revision ?? 0,
    source: options.source ?? 'default',
    updated_at: options.updated_at ?? null,
    updated_by: options.updated_by ?? null,
    document,
    items,
    warnings: missing.map(item => ({
      item_id: item.item_id,
      metric_id: item.metric_id,
      code: 'missing_data_source',
      message: `${item.title}（${item.metric.label}）缺少数据源：${item.missing_reason ?? '暂无内部数据源'}`,
    })),
    missing_sources,
    can_apply: missing_sources.length === 0,
    catalog: overviewDashboardMetrics(dashboard),
  };
}

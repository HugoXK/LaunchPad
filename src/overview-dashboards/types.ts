import { PR_METRICS_DEFINITIONS } from '../pr-metrics/definitions.js';
import type { DeliveryTimeseriesPoint } from '../pr-metrics/types.js';
import { fail } from '../core/security.js';

export const OVERVIEW_DASHBOARD_KINDS = ['delivery', 'ops'] as const;
export type OverviewDashboardKind = (typeof OVERVIEW_DASHBOARD_KINDS)[number];

export const OVERVIEW_DASHBOARD_CHART_TYPES = ['stat', 'trend'] as const;
export type OverviewDashboardChartType = (typeof OVERVIEW_DASHBOARD_CHART_TYPES)[number];

export const OVERVIEW_DASHBOARD_SPANS = ['half', 'full'] as const;
export type OverviewDashboardSpan = (typeof OVERVIEW_DASHBOARD_SPANS)[number];

export const OVERVIEW_DASHBOARD_SCHEMA_VERSION = 1;
export const OVERVIEW_DASHBOARD_MAX_ITEMS = 24;
export const OVERVIEW_DASHBOARD_MAX_CHANGE_NOTE_CHARS = 500;
export const OVERVIEW_DASHBOARD_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

export interface OverviewDashboardMetric {
  id: string;
  dashboard: OverviewDashboardKind;
  label: string;
  description: string;
  unit: string;
  chart_types: OverviewDashboardChartType[];
  available: boolean;
  missing_reason?: string;
  /** Delivery only: the shared PR metrics definition used to resolve the current value. */
  delivery_metric_id?: string;
  /** Delivery only: the weekly timeseries field used by trend charts, when available. */
  series_field?: keyof DeliveryTimeseriesPoint;
}

export interface OverviewDashboardItem {
  item_id: string;
  metric_id: string;
  chart_type: OverviewDashboardChartType;
  title: string;
  span: OverviewDashboardSpan;
}

export interface OverviewDashboardDocument {
  schema_version: 1;
  dashboard: OverviewDashboardKind;
  items: OverviewDashboardItem[];
}

export const OVERVIEW_DASHBOARD_ITEM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const TITLE_MAX_CHARS = 80;

const DELIVERY_SPECS: Array<[string, keyof DeliveryTimeseriesPoint | null, OverviewDashboardChartType[]]> = [
  ['pr_opened', 'opened_count', ['stat', 'trend']],
  ['pr_merged', 'merged_count', ['stat', 'trend']],
  ['closed_unmerged_rate', null, ['stat']],
  ['net_backlog_change', null, ['stat']],
  ['bot_pr_adoption_rate', null, ['stat']],
  ['draft_to_ready', null, ['stat']],
  ['ttfr', 'ttfr_p50_hours', ['stat', 'trend']],
  ['review_to_approval', null, ['stat']],
  ['approval_to_merge', null, ['stat']],
  ['changes_requested_rate', null, ['stat']],
  ['open_conflict_rate', 'conflict_ratio_pct', ['stat', 'trend']],
  ['ever_conflicted_rate', 'ever_conflicted_rate_pct', ['stat', 'trend']],
  ['conflict_resolutions', null, ['stat']],
  ['revert_rate', 'revert_rate_per_1k', ['stat', 'trend']],
  ['review_coverage_rate', 'review_coverage_rate_pct', ['stat', 'trend']],
  ['bare_merge_rate', 'bare_merge_rate_pct', ['stat', 'trend']],
  ['ai_finding_resolution_rate', 'ai_resolution_rate_pct', ['stat', 'trend']],
  ['ai_finding_dismissed_rate', 'ai_dismissed_rate_pct', ['stat', 'trend']],
  ['issue_opened', 'issue_created_count', ['stat', 'trend']],
  ['issue_closed', 'issue_closed_count', ['stat', 'trend']],
  ['issue_ttfr', null, ['stat']],
  ['issue_close_cycle', 'issue_close_p50_hours', ['stat', 'trend']],
  ['ci_first_pass_rate', 'ci_first_pass_rate_pct', ['stat', 'trend']],
  ['ci_rerun_waste_rate', 'ci_rerun_rate_pct', ['stat', 'trend']],
  ['ci_duration', 'ci_duration_p50_hours', ['stat', 'trend']],
];

const DELIVERY_METRICS: OverviewDashboardMetric[] = DELIVERY_SPECS.map(([id, seriesField, chartTypes]) => {
  const definition = PR_METRICS_DEFINITIONS.find(d => d.id === id);
  if (!definition) throw new Error(`overview dashboard catalog references unknown PR metric ${id}`);
  return {
    id,
    dashboard: 'delivery',
    label: definition.label,
    description: definition.formula,
    unit: definition.unit,
    chart_types: chartTypes,
    available: true,
    delivery_metric_id: id,
    ...(seriesField ? { series_field: seriesField } : {}),
  };
});

const OPS_MISSING_REASON = '暂无内部现网数据源：尚未接入外部可用性/延迟/线上故障采集，本切片仅保留指标目录与空布局。';

const OPS_METRICS: OverviewDashboardMetric[] = [
  { id: 'ops.availability', dashboard: 'ops', label: '服务可用性', description: '统计窗口内目标服务的可用性百分比。', unit: 'pct', chart_types: ['stat', 'trend'], available: false, missing_reason: OPS_MISSING_REASON },
  { id: 'ops.latency_p95', dashboard: 'ops', label: '响应延迟 P95', description: '统计窗口内请求延迟的 P95 分位值。', unit: 'ms', chart_types: ['stat', 'trend'], available: false, missing_reason: OPS_MISSING_REASON },
  { id: 'ops.incident_count', dashboard: 'ops', label: '线上故障数', description: '统计窗口内记录的线上故障/事故数量。', unit: 'count', chart_types: ['stat'], available: false, missing_reason: OPS_MISSING_REASON },
  { id: 'ops.mttr', dashboard: 'ops', label: '故障恢复时长 MTTR', description: '统计窗口内线上故障从发现到恢复的平均时长。', unit: 'hours', chart_types: ['stat', 'trend'], available: false, missing_reason: OPS_MISSING_REASON },
];

export const OVERVIEW_DASHBOARD_METRICS: readonly OverviewDashboardMetric[] = [...DELIVERY_METRICS, ...OPS_METRICS];

export function isOverviewDashboardKind(value: unknown): value is OverviewDashboardKind {
  return value === 'delivery' || value === 'ops';
}

export function overviewDashboardMetrics(dashboard: OverviewDashboardKind): OverviewDashboardMetric[] {
  return OVERVIEW_DASHBOARD_METRICS.filter(m => m.dashboard === dashboard);
}

export function overviewDashboardMetric(dashboard: OverviewDashboardKind, metricId: string): OverviewDashboardMetric | undefined {
  return OVERVIEW_DASHBOARD_METRICS.find(m => m.dashboard === dashboard && m.id === metricId);
}

export function defaultOverviewDashboardDocument(dashboard: OverviewDashboardKind): OverviewDashboardDocument {
  return { schema_version: OVERVIEW_DASHBOARD_SCHEMA_VERSION, dashboard, items: [] };
}

function invalid(field: string, error: string): never {
  return fail(400, 'overview_dashboard_invalid', field, { errors: [error] });
}

function parseTitle(raw: unknown, fallback: string, field: string): string {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') invalid(field, 'title must be a string');
  const title = raw.trim();
  if (!title) return fallback;
  if (title.length > TITLE_MAX_CHARS) invalid(field, `title must be at most ${TITLE_MAX_CHARS} characters`);
  if (/[\u0000-\u001f\u007f<>]/.test(title)) invalid(field, 'title must be plain text (no control characters or HTML markup)');
  return title;
}

function parseItem(dashboard: OverviewDashboardKind, raw: unknown, field: string, usedIds: Set<string>, nextId: () => string): OverviewDashboardItem {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid(field, 'item must be an object');
  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!['item_id', 'metric_id', 'chart_type', 'title', 'span'].includes(key)) invalid(`${field}.${key}`, 'unknown item field');
  }
  if (typeof input.metric_id !== 'string' || !input.metric_id) invalid(`${field}.metric_id`, 'metric_id is required');
  const metric = overviewDashboardMetric(dashboard, input.metric_id);
  if (!metric) invalid(`${field}.metric_id`, `unknown metric ${input.metric_id} for dashboard ${dashboard}`);
  let itemId: string;
  if (input.item_id === undefined || input.item_id === null || input.item_id === '') {
    itemId = nextId();
  } else {
    if (typeof input.item_id !== 'string' || !OVERVIEW_DASHBOARD_ITEM_ID_PATTERN.test(input.item_id)) {
      invalid(`${field}.item_id`, 'item_id must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$');
    }
    itemId = input.item_id;
    if (usedIds.has(itemId)) invalid(`${field}.item_id`, `duplicate item_id ${itemId}`);
  }
  const chartTypeRaw = input.chart_type === undefined ? 'stat' : input.chart_type;
  if (chartTypeRaw !== 'stat' && chartTypeRaw !== 'trend') invalid(`${field}.chart_type`, 'chart_type must be stat or trend');
  const chartType = chartTypeRaw as OverviewDashboardChartType;
  if (!metric.chart_types.includes(chartType)) invalid(`${field}.chart_type`, `metric ${metric.id} supports ${metric.chart_types.join('/')} charts`);
  const spanRaw = input.span === undefined ? 'half' : input.span;
  if (spanRaw !== 'half' && spanRaw !== 'full') invalid(`${field}.span`, 'span must be half or full');
  usedIds.add(itemId);
  return {
    item_id: itemId,
    metric_id: metric.id,
    chart_type: chartType,
    title: parseTitle(input.title, metric.label, `${field}.title`),
    span: spanRaw,
  };
}

/** Validates and normalizes an item list for one dashboard; rejects unknown metrics, fields and markup titles. */
export function normalizeOverviewDashboardDocument(dashboard: OverviewDashboardKind, rawItems: unknown): OverviewDashboardDocument {
  if (!Array.isArray(rawItems)) invalid('items', 'items must be an array');
  if (rawItems.length > OVERVIEW_DASHBOARD_MAX_ITEMS) invalid('items', `at most ${OVERVIEW_DASHBOARD_MAX_ITEMS} items are allowed`);
  const usedIds = new Set<string>();
  let counter = 0;
  const nextId = () => {
    do counter += 1; while (usedIds.has(`w${counter}`));
    return `w${counter}`;
  };
  const items = rawItems.map((raw, index) => parseItem(dashboard, raw, `items[${index}]`, usedIds, nextId));
  return { schema_version: OVERVIEW_DASHBOARD_SCHEMA_VERSION, dashboard, items };
}

/** Re-validates a stored document under the current catalog. */
export function parseStoredOverviewDashboardDocument(dashboard: OverviewDashboardKind, raw: unknown): OverviewDashboardDocument {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid('document', 'document must be an object');
  const doc = value as Record<string, unknown>;
  if (doc.dashboard !== undefined && doc.dashboard !== dashboard) invalid('dashboard', 'document dashboard mismatch');
  return normalizeOverviewDashboardDocument(dashboard, doc.items ?? []);
}

/**
 * Applies assistant-friendly edit operations (add / remove / move / update) to the current saved layout.
 * The result is always normalized and validated against the fixed catalog again.
 */
export function applyOverviewDashboardOperations(
  dashboard: OverviewDashboardKind,
  current: OverviewDashboardDocument,
  rawOperations: unknown,
): OverviewDashboardDocument {
  if (!Array.isArray(rawOperations) || !rawOperations.length) invalid('operations', 'operations must be a non-empty array');
  if (rawOperations.length > OVERVIEW_DASHBOARD_MAX_ITEMS * 2) invalid('operations', 'too many operations');
  const items: OverviewDashboardItem[] = current.items.map(item => ({ ...item }));
  const usedIds = new Set(items.map(item => item.item_id));
  let counter = 0;
  const nextId = () => {
    do counter += 1; while (usedIds.has(`w${counter}`));
    return `w${counter}`;
  };
  const findIndex = (itemId: unknown, field: string): number => {
    if (typeof itemId !== 'string' || !itemId) invalid(field, 'item_id is required');
    const index = items.findIndex(item => item.item_id === itemId);
    if (index < 0) invalid(field, `unknown item_id ${itemId}`);
    return index;
  };
  for (const [index, raw] of rawOperations.entries()) {
    const field = `operations[${index}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid(field, 'operation must be an object');
    const op = raw as Record<string, unknown>;
    for (const key of Object.keys(op)) {
      if (!['action', 'item_id', 'metric_id', 'chart_type', 'title', 'span', 'to_index', 'position'].includes(key)) invalid(`${field}.${key}`, 'unknown operation field');
    }
    const action = op.action;
    if (action === 'add') {
      if (items.length >= OVERVIEW_DASHBOARD_MAX_ITEMS) invalid(field, `at most ${OVERVIEW_DASHBOARD_MAX_ITEMS} items are allowed`);
      if (typeof op.metric_id !== 'string' || !op.metric_id) invalid(`${field}.metric_id`, 'metric_id is required for add');
      const metric = overviewDashboardMetric(dashboard, op.metric_id);
      if (!metric) invalid(`${field}.metric_id`, `unknown metric ${op.metric_id} for dashboard ${dashboard}`);
      const itemId = typeof op.item_id === 'string' && op.item_id ? op.item_id : nextId();
      if (!OVERVIEW_DASHBOARD_ITEM_ID_PATTERN.test(itemId)) invalid(`${field}.item_id`, 'item_id must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$');
      if (usedIds.has(itemId)) invalid(`${field}.item_id`, `duplicate item_id ${itemId}`);
      const item = parseItem(dashboard, {
        item_id: itemId,
        metric_id: op.metric_id,
        chart_type: op.chart_type,
        title: op.title,
        span: op.span,
      }, field, usedIds, nextId);
      let at = items.length;
      if (op.position !== undefined) {
        if (!Number.isSafeInteger(op.position) || (op.position as number) < 0 || (op.position as number) > items.length) invalid(`${field}.position`, 'position is out of range');
        at = op.position as number;
      }
      items.splice(at, 0, item);
    } else if (action === 'remove') {
      const at = findIndex(op.item_id, `${field}.item_id`);
      const [removed] = items.splice(at, 1);
      if (removed) usedIds.delete(removed.item_id);
    } else if (action === 'move') {
      const at = findIndex(op.item_id, `${field}.item_id`);
      if (!Number.isSafeInteger(op.to_index) || (op.to_index as number) < 0 || (op.to_index as number) >= items.length) invalid(`${field}.to_index`, 'to_index is out of range');
      const [moved] = items.splice(at, 1);
      if (moved) items.splice(op.to_index as number, 0, moved);
    } else if (action === 'update') {
      const at = findIndex(op.item_id, `${field}.item_id`);
      const existing = items[at]!;
      if (op.metric_id !== undefined && op.metric_id !== existing.metric_id) invalid(`${field}.metric_id`, 'update cannot change metric_id; remove and add a new chart instead');
      usedIds.delete(existing.item_id);
      const nextRaw: Record<string, unknown> = { ...existing };
      if (op.chart_type !== undefined) nextRaw.chart_type = op.chart_type;
      if (op.title !== undefined) nextRaw.title = op.title;
      if (op.span !== undefined) nextRaw.span = op.span;
      items[at] = parseItem(dashboard, nextRaw, field, usedIds, nextId);
    } else {
      invalid(`${field}.action`, 'action must be add, remove, move or update');
    }
  }
  return normalizeOverviewDashboardDocument(dashboard, items);
}

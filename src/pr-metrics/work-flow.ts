import { metrics } from './repo.js';
import type { Store } from '../storage/database.js';

/** Versioned contract for internal Issue/PR daily flow metrics, shared with the public board definition. */
export const WORK_FLOW_DEFINITIONS_VERSION = '2026-12-work-flow-v1';
export const WORK_FLOW_WINDOWS = ['7d', '30d', '90d', 'all'] as const;
export type WorkFlowWindow = (typeof WORK_FLOW_WINDOWS)[number];

export interface WorkFlowRow {
  state?: unknown;
  created_at?: unknown;
  closed_at?: unknown;
  merged_at?: unknown;
}

export interface IssueWorkFlowSeries {
  start: string;
  end: string;
  opened: number[];
  closed: number[];
  open: number[];
}

export interface PrWorkFlowSeries {
  start: string;
  end: string;
  opened: number[];
  merged: number[];
  closed_unmerged: number[];
  open: number[];
}

export interface IssueWorkFlowBlock {
  available: boolean;
  opened: number;
  closed: number;
  open: number;
  series: IssueWorkFlowSeries | null;
}

export interface PrWorkFlowBlock {
  available: boolean;
  opened: number;
  merged: number;
  closed_unmerged: number;
  open: number;
  series: PrWorkFlowSeries | null;
}

export interface RepositoryWorkFlow {
  repository_id: string;
  definitions_version: string;
  window: WorkFlowWindow;
  timezone: 'UTC';
  complete: boolean;
  backfill_status: string;
  generated_at: string;
  issues: IssueWorkFlowBlock;
  prs: PrWorkFlowBlock;
}

export function parseWorkFlowWindow(raw: string | null | undefined): WorkFlowWindow | null {
  if (raw == null || raw === '') return '30d';
  return (WORK_FLOW_WINDOWS as readonly string[]).includes(raw) ? raw as WorkFlowWindow : null;
}

export function utcDay(value: unknown): string | null {
  let text = '';
  if (value instanceof Date) text = value.toISOString();
  else if (typeof value === 'string' && value.trim()) text = value.trim();
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
}

function bump(map: Map<string, number>, day: string): void {
  map.set(day, (map.get(day) ?? 0) + 1);
}

function countRows(rows: WorkFlowRow[], kind: 'issues' | 'prs'): {
  created: Map<string, number>;
  closed: Map<string, number>;
  merged: Map<string, number>;
} {
  const created = new Map<string, number>();
  const closed = new Map<string, number>();
  const merged = new Map<string, number>();
  for (const row of rows) {
    const state = String(row.state ?? '').toLowerCase();
    const createdDay = utcDay(row.created_at);
    if (!createdDay) continue;
    bump(created, createdDay);
    if (kind === 'issues') {
      // Only currently closed issues contribute a close day: a reopened issue has no closed_at and
      // therefore counts as open from creation, matching public-board work_trend.daily_trend.
      if (state === 'closed') {
        const closedDay = utcDay(row.closed_at);
        if (closedDay) bump(closed, closedDay);
      }
    } else {
      const mergedDay = state === 'merged' ? utcDay(row.merged_at) : null;
      if (mergedDay) bump(merged, mergedDay);
      if (state === 'closed') {
        const closedDay = utcDay(row.closed_at);
        if (closedDay) bump(closed, closedDay);
      } else if (state === 'merged') {
        const closedDay = utcDay(row.closed_at) ?? mergedDay;
        if (closedDay) bump(closed, closedDay);
      }
    }
  }
  return { created, closed, merged };
}

function dayRange(start: string, end: string): string[] {
  const days: string[] = [];
  const startMs = Date.parse(`${start}T00:00:00.000Z`);
  const endMs = Date.parse(`${end}T00:00:00.000Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return days;
  for (let ms = startMs; ms <= endMs; ms += 86_400_000) days.push(new Date(ms).toISOString().slice(0, 10));
  return days;
}

function rangeBounds(counts: Array<Map<string, number>>): { start: string; end: string } | null {
  const days: string[] = [];
  for (const map of counts) for (const day of map.keys()) days.push(day);
  if (!days.length) return null;
  days.sort();
  return { start: days[0]!, end: days[days.length - 1]! };
}

function sliceWindow<T>(values: T[], window: WorkFlowWindow): T[] {
  if (window === 'all') return values;
  const days = Number(window.slice(0, -1));
  return values.slice(Math.max(0, values.length - days));
}

/**
 * Canonical daily Issue/PR flow contract (UTC days, current created/closed/merged timestamps):
 * - issues: opened / closed / open (open = cumulative opened - closed; reopened counts as open from creation)
 * - prs: opened / merged / closed_unmerged / open (a merged PR is never "closed unmerged"; open = opened - closed)
 * The full history is accumulated before slicing, so stock at the start of a window includes older objects.
 */
export function computeWorkFlow(input: {
  issues: WorkFlowRow[];
  prs: WorkFlowRow[];
  window: WorkFlowWindow;
  complete: boolean;
  backfillStatus?: string;
  nowMs?: number;
  repositoryId?: string;
}): RepositoryWorkFlow {
  const nowMs = input.nowMs ?? Date.now();
  const generatedAt = new Date(nowMs).toISOString();
  const today = generatedAt.slice(0, 10);
  const issueCounts = countRows(input.issues, 'issues');
  const prCounts = countRows(input.prs, 'prs');

  const build = (
    counts: ReturnType<typeof countRows>,
    kind: 'issues' | 'prs',
  ): IssueWorkFlowBlock | PrWorkFlowBlock => {
    const bounds = rangeBounds([counts.created, counts.closed, counts.merged]);
    if (!bounds) {
      if (kind === 'issues') return { available: false, opened: 0, closed: 0, open: 0, series: null };
      return { available: false, opened: 0, merged: 0, closed_unmerged: 0, open: 0, series: null };
    }
    const end = bounds.end > today ? bounds.end : today;
    const days = dayRange(bounds.start, end);
    const opened: number[] = [];
    const closedRaw: number[] = [];
    const merged: number[] = [];
    const open: number[] = [];
    let stillOpen = 0;
    for (const day of days) {
      const dayOpened = counts.created.get(day) ?? 0;
      const dayClosed = counts.closed.get(day) ?? 0;
      const dayMerged = counts.merged.get(day) ?? 0;
      stillOpen += dayOpened - dayClosed;
      opened.push(dayOpened);
      closedRaw.push(dayClosed);
      merged.push(dayMerged);
      open.push(stillOpen);
    }
    const wOpened = sliceWindow(opened, input.window);
    const wClosedRaw = sliceWindow(closedRaw, input.window);
    const wMerged = sliceWindow(merged, input.window);
    const wOpen = sliceWindow(open, input.window);
    const startDay = days[days.length - wOpen.length]!;
    const endDay = end;
    if (kind === 'issues') {
      return {
        available: true,
        opened: wOpened.reduce((sum, n) => sum + n, 0),
        closed: wClosedRaw.reduce((sum, n) => sum + n, 0),
        open: wOpen[wOpen.length - 1] ?? 0,
        series: { start: startDay, end: endDay, opened: wOpened, closed: wClosedRaw, open: wOpen },
      };
    }
    // Mirrors public-board work_trend.py: merged PRs also carry closed_at, so closed_unmerged is the
    // per-day difference max(0, closed - merged); open stock still subtracts all closed events.
    const wClosedUnmerged = wClosedRaw.map((closed, i) => Math.max(0, closed - (wMerged[i] ?? 0)));
    return {
      available: true,
      opened: wOpened.reduce((sum, n) => sum + n, 0),
      merged: wMerged.reduce((sum, n) => sum + n, 0),
      closed_unmerged: wClosedUnmerged.reduce((sum, n) => sum + n, 0),
      open: wOpen[wOpen.length - 1] ?? 0,
      series: { start: startDay, end: endDay, opened: wOpened, merged: wMerged, closed_unmerged: wClosedUnmerged, open: wOpen },
    };
  };

  return {
    repository_id: input.repositoryId ?? '',
    definitions_version: WORK_FLOW_DEFINITIONS_VERSION,
    window: input.window,
    timezone: 'UTC',
    complete: input.complete,
    backfill_status: input.backfillStatus ?? 'pending',
    generated_at: generatedAt,
    issues: build(issueCounts, 'issues') as IssueWorkFlowBlock,
    prs: build(prCounts, 'prs') as PrWorkFlowBlock,
  };
}

export async function queryRepositoryWorkFlow(
  store: Store,
  repositoryId: string,
  options: { window?: WorkFlowWindow; nowMs?: number } = {},
): Promise<RepositoryWorkFlow> {
  const window = options.window ?? '30d';
  const [issueRows, prRows, job] = await Promise.all([
    metrics.all(store, 'SELECT state, created_at, closed_at FROM issue_lifecycle_metrics WHERE repository_id=?', repositoryId),
    metrics.all(store, 'SELECT state, created_at, closed_at, merged_at FROM pr_lifecycle_metrics WHERE repository_id=?', repositoryId),
    metrics.get(store, 'SELECT status FROM pr_metrics_backfill_jobs WHERE repository_id=?', repositoryId),
  ]);
  const backfillStatus = job ? String(job.status || 'pending') : 'pending';
  return computeWorkFlow({
    issues: issueRows as WorkFlowRow[],
    prs: prRows as WorkFlowRow[],
    window,
    complete: backfillStatus === 'completed',
    backfillStatus,
    nowMs: options.nowMs,
    repositoryId,
  });
}

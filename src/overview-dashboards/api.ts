import { repository, type Actor } from '../app/auth.js';
import { fail, type Json } from '../core/security.js';
import { parseDeliveryWindow } from '../pr-metrics/snapshot.js';
import type { Store } from '../storage/database.js';
import { resolveOverviewDashboardDocument } from './resolve.js';
import { listOverviewDashboardRevisions, readOverviewDashboard } from './storage.js';
import { isOverviewDashboardKind, overviewDashboardMetrics, type OverviewDashboardKind } from './types.js';

/**
 * Read-only console API for per-project overview dashboards (#54 slice 2). Writes are intentionally only
 * exposed through the human management-assistant preview/apply/cancel commands, never directly from the console.
 */
export async function overviewDashboardsApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
): Promise<Json | undefined> {
  const match = /^\/api\/repositories\/([^/]+)\/overview-dashboards(?:\/([^/]+))?(?:\/(revisions))?$/.exec(url.pathname);
  if (!match) return undefined;
  const id = decodeURIComponent(match[1]!);
  repository(store, user, id);
  const rawDashboard = match[2];
  const revisionsTail = match[3];

  if (!rawDashboard) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    const stored = {
      delivery: await readOverviewDashboard(store, id, 'delivery'),
      ops: await readOverviewDashboard(store, id, 'ops'),
    };
    return {
      repository_id: id,
      dashboards: stored,
      catalog: {
        delivery: overviewDashboardMetrics('delivery'),
        ops: overviewDashboardMetrics('ops'),
      },
    } as unknown as Json;
  }

  if (!isOverviewDashboardKind(rawDashboard)) return fail(404, 'overview_dashboard_not_found');
  const dashboard = rawDashboard as OverviewDashboardKind;

  if (method !== 'GET') return fail(405, 'method_not_allowed');

  if (revisionsTail) {
    const stored = await readOverviewDashboard(store, id, dashboard);
    return {
      repository_id: id,
      dashboard,
      active_revision: stored.active_revision,
      revisions: await listOverviewDashboardRevisions(store, id, dashboard),
    } as unknown as Json;
  }

  const window = parseDeliveryWindow(url.searchParams.get('window'), '7d');
  const stored = await readOverviewDashboard(store, id, dashboard);
  const resolution = await resolveOverviewDashboardDocument(store, id, dashboard, stored.document, {
    window,
    revision: stored.active_revision,
    source: stored.source,
    updated_at: stored.updated_at,
    updated_by: stored.updated_by,
  });
  return {
    ...resolution,
    project_id: id,
    console_path: `#/projects/${id}/overview/${dashboard === 'delivery' ? 'delivery' : 'ops'}`,
  } as unknown as Json;
}

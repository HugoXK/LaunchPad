import type { Store } from '../storage/database.js';
import { authorize, type ActorContext } from '../identity/authorization.js';
import { fail, type Json } from '../core/security.js';
import { parseDeliveryWindow } from '../pr-metrics/snapshot.js';
import { resolveOverviewDashboardDocument } from './resolve.js';
import {
  applyOverviewDashboardDraft,
  assertOwnedDraft,
  cancelOverviewDashboardDraft,
  createOverviewDashboardDraft,
  listOverviewDashboardRevisions,
  readOverviewDashboard,
  readOverviewDashboardDraft,
  type OverviewDashboardDraft,
} from './storage.js';
import {
  applyOverviewDashboardOperations,
  isOverviewDashboardKind,
  normalizeOverviewDashboardDocument,
  OVERVIEW_DASHBOARD_DRAFT_TTL_MS,
  type OverviewDashboardKind,
} from './types.js';

export const OVERVIEW_DASHBOARD_MANAGEMENT_QUERIES = [
  'get_overview_dashboard',
  'list_overview_dashboard_revisions',
] as const;

export const OVERVIEW_DASHBOARD_MANAGEMENT_COMMANDS = [
  'overview_dashboard.preview',
  'overview_dashboard.apply',
  'overview_dashboard.cancel',
] as const;

export const OVERVIEW_DASHBOARD_MANAGEMENT_QUERY_SET = new Set<string>(OVERVIEW_DASHBOARD_MANAGEMENT_QUERIES);
export const OVERVIEW_DASHBOARD_MANAGEMENT_COMMAND_SET = new Set<string>(OVERVIEW_DASHBOARD_MANAGEMENT_COMMANDS);

export function overviewDashboardConsolePath(projectId: string, dashboard: OverviewDashboardKind): string {
  return `#/projects/${projectId}/overview/${dashboard === 'delivery' ? 'delivery' : 'ops'}`;
}

function dashboardArg(args: Record<string, any>, required = true): OverviewDashboardKind | undefined {
  if (args.dashboard === undefined && !required) return undefined;
  if (!isOverviewDashboardKind(args.dashboard)) return fail(400, 'invalid_management_arguments', 'dashboard');
  return args.dashboard;
}

async function projectName(store: Store, projectId: string): Promise<string> {
  const [repo] = await store.pg.sql`SELECT id, full_name FROM repositories WHERE id=${projectId}`;
  if (!repo) return fail(404, 'repository_not_found');
  return String(repo.full_name);
}

export async function runOverviewDashboardManagementQuery(
  store: Store,
  actor: ActorContext,
  operation: string,
  projectId: string,
  args: Record<string, any>,
  projectRevision: string,
): Promise<Json> {
  authorize(actor, 'config.write', { project_id: projectId });
  const name = await projectName(store, projectId);
  const dashboard = dashboardArg(args)!;
  const consolePath = overviewDashboardConsolePath(projectId, dashboard);

  if (operation === 'get_overview_dashboard') {
    const window = parseDeliveryWindow(typeof args.window === 'string' ? args.window : undefined, '7d');
    const stored = await readOverviewDashboard(store, projectId, dashboard);
    const resolution = await resolveOverviewDashboardDocument(store, projectId, dashboard, stored.document, {
      window,
      revision: stored.active_revision,
      source: stored.source,
      updated_at: stored.updated_at,
      updated_by: stored.updated_by,
    });
    const revisions = await listOverviewDashboardRevisions(store, projectId, dashboard, 10);
    return {
      ...resolution,
      project_id: projectId,
      project_name: name,
      revision: projectRevision,
      saved_revision: stored.active_revision,
      revisions,
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'list_overview_dashboard_revisions') {
    const limit = Number.isSafeInteger(args.limit) ? Math.max(1, Math.min(100, args.limit)) : 20;
    return {
      project_id: projectId,
      project_name: name,
      revision: projectRevision,
      dashboard,
      revisions: await listOverviewDashboardRevisions(store, projectId, dashboard, limit),
      console_path: consolePath,
    } as unknown as Json;
  }

  return fail(400, 'invalid_management_arguments');
}

export async function executeOverviewDashboardManagementCommand(
  store: Store,
  actor: ActorContext,
  operation: string,
  projectId: string,
  args: Record<string, any>,
): Promise<Json> {
  authorize(actor, 'config.write', { project_id: projectId });
  const name = await projectName(store, projectId);

  if (operation === 'overview_dashboard.preview') {
    const dashboard = dashboardArg(args)!;
    const hasItems = args.items !== undefined;
    const hasOperations = args.operations !== undefined;
    if (hasItems === hasOperations) {
      return fail(400, 'invalid_management_arguments', hasItems ? 'items' : 'operations');
    }
    const current = await readOverviewDashboard(store, projectId, dashboard);
    const document = hasOperations
      ? applyOverviewDashboardOperations(dashboard, current.document, args.operations)
      : normalizeOverviewDashboardDocument(dashboard, args.items);
    const draft = await createOverviewDashboardDraft(store, projectId, dashboard, actor.principal_id, document);
    const preview = await resolveOverviewDashboardDocument(store, projectId, dashboard, draft.document, {
      window: '7d',
      revision: draft.base_revision,
      source: current.source,
      updated_at: current.updated_at,
      updated_by: current.updated_by,
    });
    return {
      draft_id: draft.id,
      project_id: projectId,
      project_name: name,
      dashboard,
      base_revision: draft.base_revision,
      preview,
      can_apply: preview.can_apply,
      warnings: preview.warnings,
      missing_sources: preview.missing_sources,
      expires_in_seconds: Math.floor(OVERVIEW_DASHBOARD_DRAFT_TTL_MS / 1000),
      console_path: overviewDashboardConsolePath(projectId, dashboard),
    } as unknown as Json;
  }

  if (operation === 'overview_dashboard.apply') {
    if (typeof args.draft_id !== 'string' || !args.draft_id) return fail(400, 'invalid_management_arguments', 'draft_id');
    const draft = await readOverviewDashboardDraft(store, args.draft_id);
    const owned = assertOwnedDraft(draft, projectId, draft?.dashboard as OverviewDashboardKind, actor.principal_id);
    const preview = await resolveOverviewDashboardDocument(store, projectId, owned.dashboard, owned.document, {
      window: '7d',
      revision: owned.base_revision,
    });
    if (!preview.can_apply) {
      return fail(400, 'overview_dashboard_missing_sources', undefined, { missing_sources: preview.missing_sources });
    }
    const saved = await applyOverviewDashboardDraft(
      store,
      projectId,
      owned.dashboard,
      owned.id,
      actor.principal_id,
      actor.principal_id,
      args.change_note,
    );
    store.audit(actor.principal_id, 'repository.overview_dashboard.updated', `${projectId}/${owned.dashboard}`, projectId);
    return {
      applied: true,
      project_id: projectId,
      project_name: name,
      dashboard: owned.dashboard,
      draft_id: owned.id,
      revision: saved.revision,
      previous_revision: saved.base_revision,
      document: saved.document,
      change_note: typeof args.change_note === 'string' ? args.change_note.trim() : '',
      console_path: overviewDashboardConsolePath(projectId, owned.dashboard),
    } as unknown as Json;
  }

  if (operation === 'overview_dashboard.cancel') {
    if (typeof args.draft_id !== 'string' || !args.draft_id) return fail(400, 'invalid_management_arguments', 'draft_id');
    const draft = await readOverviewDashboardDraft(store, args.draft_id);
    const owned = assertOwnedDraft(draft, projectId, draft?.dashboard as OverviewDashboardKind, actor.principal_id, true);
    const cancelled = await cancelOverviewDashboardDraft(store, projectId, owned.dashboard, owned.id, actor.principal_id);
    store.audit(actor.principal_id, 'repository.overview_dashboard.draft_cancelled', `${projectId}/${owned.dashboard}/${owned.id}`, projectId);
    return {
      cancelled: cancelled.cancelled,
      project_id: projectId,
      project_name: name,
      dashboard: owned.dashboard,
      draft_id: owned.id,
      revision: owned.base_revision,
      console_path: overviewDashboardConsolePath(projectId, owned.dashboard),
    } as unknown as Json;
  }

  return fail(400, 'invalid_management_arguments');
}

export type { OverviewDashboardDraft };

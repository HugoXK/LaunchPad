import type { Queryable } from '../db/database.js';
import type { Store } from '../storage/database.js';
import { fail, randomId } from '../core/security.js';
import { lockProjectConfiguration } from '../projects/repo/configuration.js';
import {
  defaultOverviewDashboardDocument,
  normalizeOverviewDashboardDocument,
  parseStoredOverviewDashboardDocument,
  OVERVIEW_DASHBOARD_DRAFT_TTL_MS,
  OVERVIEW_DASHBOARD_MAX_CHANGE_NOTE_CHARS,
  type OverviewDashboardDocument,
  type OverviewDashboardKind,
} from './types.js';

export interface StoredOverviewDashboard {
  repository_id: string;
  dashboard: OverviewDashboardKind;
  active_revision: number;
  source: 'default' | 'stored';
  updated_at: string | null;
  updated_by: string | null;
  document: OverviewDashboardDocument;
}

export interface OverviewDashboardRevisionSummary {
  repository_id: string;
  dashboard: OverviewDashboardKind;
  revision: number;
  active: boolean;
  item_count: number;
  change_note: string;
  actor_id: string | null;
  created_at: string;
}

export interface OverviewDashboardRevision extends OverviewDashboardRevisionSummary {
  document: OverviewDashboardDocument;
}

export interface OverviewDashboardDraft {
  id: string;
  repository_id: string;
  dashboard: OverviewDashboardKind;
  principal_id: string;
  base_revision: number;
  document: OverviewDashboardDocument;
  state: 'open' | 'applied' | 'cancelled';
  created_at: string;
  updated_at: string;
  applied_revision: number | null;
}

function iso(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function changeNote(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') return fail(400, 'overview_dashboard_invalid', 'change_note', { errors: ['change_note must be a string'] });
  const note = raw.trim();
  if (note.length > OVERVIEW_DASHBOARD_MAX_CHANGE_NOTE_CHARS) {
    return fail(400, 'overview_dashboard_invalid', 'change_note', { errors: [`change_note must be at most ${OVERVIEW_DASHBOARD_MAX_CHANGE_NOTE_CHARS} characters`] });
  }
  return note;
}

function parseDocument(dashboard: OverviewDashboardKind, raw: unknown): OverviewDashboardDocument {
  return parseStoredOverviewDashboardDocument(dashboard, raw);
}

function summary(row: Record<string, unknown>, dashboard: OverviewDashboardKind, document: OverviewDashboardDocument): OverviewDashboardRevisionSummary {
  return {
    repository_id: String(row.repository_id),
    dashboard,
    revision: Number(row.revision),
    active: row.active === true || row.active === 1,
    item_count: document.items.length,
    change_note: String(row.change_note ?? ''),
    actor_id: row.actor_id ? String(row.actor_id) : null,
    created_at: iso(row.created_at) ?? '',
  };
}

function draftFromRow(row: Record<string, unknown>): OverviewDashboardDraft {
  const dashboard = String(row.dashboard) as OverviewDashboardKind;
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    dashboard,
    principal_id: String(row.principal_id),
    base_revision: Number(row.base_revision),
    document: parseDocument(dashboard, row.document),
    state: String(row.state) as OverviewDashboardDraft['state'],
    created_at: iso(row.created_at) ?? '',
    updated_at: iso(row.updated_at) ?? '',
    applied_revision: row.applied_revision == null ? null : Number(row.applied_revision),
  };
}

async function activeRevision(sql: Queryable, repositoryId: string, dashboard: OverviewDashboardKind): Promise<number> {
  const [row] = await sql`SELECT active_revision FROM overview_dashboard_heads WHERE repository_id=${repositoryId} AND dashboard=${dashboard}`;
  return row ? Number(row.active_revision) : 0;
}

export async function readOverviewDashboard(store: Store, repositoryId: string, dashboard: OverviewDashboardKind): Promise<StoredOverviewDashboard> {
  const [row] = await store.pg.sql`
    SELECT h.active_revision, h.updated_at, h.updated_by, r.document::text AS document
    FROM overview_dashboard_heads h
    JOIN overview_dashboard_revisions r
      ON r.repository_id=h.repository_id AND r.dashboard=h.dashboard AND r.revision=h.active_revision
    WHERE h.repository_id=${repositoryId} AND h.dashboard=${dashboard}`;
  if (!row) {
    return {
      repository_id: repositoryId,
      dashboard,
      active_revision: 0,
      source: 'default',
      updated_at: null,
      updated_by: null,
      document: defaultOverviewDashboardDocument(dashboard),
    };
  }
  return {
    repository_id: repositoryId,
    dashboard,
    active_revision: Number(row.active_revision),
    source: 'stored',
    updated_at: iso(row.updated_at),
    updated_by: row.updated_by ? String(row.updated_by) : null,
    document: parseDocument(dashboard, row.document),
  };
}

export async function listOverviewDashboardRevisions(
  store: Store,
  repositoryId: string,
  dashboard: OverviewDashboardKind,
  limit = 20,
): Promise<OverviewDashboardRevisionSummary[]> {
  const rows = await store.pg.sql`
    SELECT r.repository_id, r.revision, r.document::text AS document, r.change_note, r.actor_id, r.created_at,
      (h.active_revision = r.revision) AS active
    FROM overview_dashboard_revisions r
    LEFT JOIN overview_dashboard_heads h
      ON h.repository_id=r.repository_id AND h.dashboard=r.dashboard
    WHERE r.repository_id=${repositoryId} AND r.dashboard=${dashboard}
    ORDER BY r.revision DESC
    LIMIT ${Math.max(1, Math.min(100, limit))}`;
  return rows.map(row => summary(row, dashboard, parseDocument(dashboard, row.document)));
}

export async function readOverviewDashboardRevision(
  store: Store,
  repositoryId: string,
  dashboard: OverviewDashboardKind,
  revision: number,
): Promise<OverviewDashboardRevision | undefined> {
  const [row] = await store.pg.sql`
    SELECT r.repository_id, r.revision, r.document::text AS document, r.change_note, r.actor_id, r.created_at,
      (h.active_revision = r.revision) AS active
    FROM overview_dashboard_revisions r
    LEFT JOIN overview_dashboard_heads h
      ON h.repository_id=r.repository_id AND h.dashboard=r.dashboard
    WHERE r.repository_id=${repositoryId} AND r.dashboard=${dashboard} AND r.revision=${revision}`;
  if (!row) return undefined;
  const document = parseDocument(dashboard, row.document);
  return { ...summary(row, dashboard, document), document };
}

async function appendRevision(
  store: Store,
  sql: Queryable,
  repositoryId: string,
  dashboard: OverviewDashboardKind,
  document: OverviewDashboardDocument,
  actorId: string | null,
  note: string,
): Promise<{ revision: number; document: OverviewDashboardDocument }> {
  const [max] = await sql`SELECT coalesce(max(revision), 0)::int AS revision FROM overview_dashboard_revisions WHERE repository_id=${repositoryId} AND dashboard=${dashboard}`;
  const revision = Number(max?.revision ?? 0) + 1;
  await sql`INSERT INTO overview_dashboard_revisions(repository_id, dashboard, revision, document, change_note, actor_id)
    VALUES(${repositoryId}, ${dashboard}, ${revision}, ${JSON.stringify(document)}::text::jsonb, ${note}, ${actorId})`;
  await sql`INSERT INTO overview_dashboard_heads(repository_id, dashboard, active_revision, updated_at, updated_by)
    VALUES(${repositoryId}, ${dashboard}, ${revision}, now(), ${actorId})
    ON CONFLICT(repository_id, dashboard) DO UPDATE SET active_revision=EXCLUDED.active_revision, updated_at=now(), updated_by=EXCLUDED.updated_by`;
  await store.changes.changed('overview_dashboard');
  return { revision, document };
}

export async function createOverviewDashboardDraft(
  store: Store,
  repositoryId: string,
  dashboard: OverviewDashboardKind,
  principalId: string,
  document: OverviewDashboardDocument,
): Promise<OverviewDashboardDraft> {
  const normalized = normalizeOverviewDashboardDocument(dashboard, document.items);
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    const baseRevision = await activeRevision(sql, repositoryId, dashboard);
    const id = 'od_' + randomId();
    const [row] = await sql`
      INSERT INTO overview_dashboard_drafts(id, repository_id, dashboard, principal_id, base_revision, document, state)
      VALUES(${id}, ${repositoryId}, ${dashboard}, ${principalId}, ${baseRevision}, ${JSON.stringify(normalized)}::text::jsonb, 'open')
      RETURNING id, repository_id, dashboard, principal_id, base_revision, document::text AS document, state, created_at, updated_at, applied_revision`;
    return draftFromRow(row!);
  });
}

export async function readOverviewDashboardDraft(store: Store, id: string): Promise<OverviewDashboardDraft | undefined> {
  const [row] = await store.pg.sql`
    SELECT id, repository_id, dashboard, principal_id, base_revision, document::text AS document, state, created_at, updated_at, applied_revision
    FROM overview_dashboard_drafts WHERE id=${id}`;
  return row ? draftFromRow(row) : undefined;
}

/** Returns a draft only when it belongs to the caller's project/dashboard/principal and is still open. */
export function assertOwnedDraft(
  draft: OverviewDashboardDraft | undefined,
  repositoryId: string,
  dashboard: OverviewDashboardKind,
  principalId: string,
  allowCancelled = false,
): OverviewDashboardDraft {
  if (!draft || draft.repository_id !== repositoryId || draft.dashboard !== dashboard || draft.principal_id !== principalId) {
    return fail(404, 'overview_dashboard_draft_not_found');
  }
  if (draft.state === 'cancelled' && !allowCancelled) return fail(409, 'overview_dashboard_draft_cancelled');
  if (draft.state === 'applied') return fail(409, 'overview_dashboard_draft_applied');
  if (Date.parse(draft.updated_at) + OVERVIEW_DASHBOARD_DRAFT_TTL_MS < Date.now()) {
    return fail(409, 'overview_dashboard_draft_expired');
  }
  return draft;
}

/**
 * Applies an open draft atomically: verifies base_revision still matches the active revision, appends a new
 * immutable revision and flips the draft to applied. Stale drafts fail with a conflict naming current_revision.
 */
export async function applyOverviewDashboardDraft(
  store: Store,
  repositoryId: string,
  dashboard: OverviewDashboardKind,
  draftId: string,
  principalId: string,
  actorId: string | null,
  rawNote?: unknown,
): Promise<{ revision: number; document: OverviewDashboardDocument; base_revision: number; draft_id: string }> {
  const note = changeNote(rawNote);
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    const [row] = await sql`
      SELECT id, repository_id, dashboard, principal_id, base_revision, document::text AS document, state, created_at, updated_at, applied_revision
      FROM overview_dashboard_drafts
      WHERE id=${draftId}
      FOR UPDATE`;
    const draft = assertOwnedDraft(row ? draftFromRow(row) : undefined, repositoryId, dashboard, principalId);
    const current = await activeRevision(sql, repositoryId, dashboard);
    if (draft.base_revision !== current) {
      return fail(409, 'overview_dashboard_revision_conflict', undefined, { current_revision: current });
    }
    const document = parseDocument(dashboard, draft.document);
    const saved = await appendRevision(store, sql, repositoryId, dashboard, document, actorId, note || `apply draft ${draft.id}`);
    await sql`UPDATE overview_dashboard_drafts SET state='applied', applied_revision=${saved.revision}, updated_at=now() WHERE id=${draft.id}`;
    return { ...saved, base_revision: current, draft_id: draft.id };
  });
}

export async function cancelOverviewDashboardDraft(
  store: Store,
  repositoryId: string,
  dashboard: OverviewDashboardKind,
  draftId: string,
  principalId: string,
): Promise<{ draft_id: string; cancelled: boolean }> {
  return store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    const [row] = await sql`
      SELECT id, repository_id, dashboard, principal_id, base_revision, document::text AS document, state, created_at, updated_at, applied_revision
      FROM overview_dashboard_drafts
      WHERE id=${draftId}
      FOR UPDATE`;
    const draft = row ? draftFromRow(row) : undefined;
    if (!draft || draft.repository_id !== repositoryId || draft.dashboard !== dashboard || draft.principal_id !== principalId) {
      return fail(404, 'overview_dashboard_draft_not_found');
    }
    if (draft.state === 'applied') return fail(409, 'overview_dashboard_draft_applied');
    if (draft.state === 'open') {
      await sql`UPDATE overview_dashboard_drafts SET state='cancelled', updated_at=now() WHERE id=${draft.id}`;
    }
    return { draft_id: draft.id, cancelled: true };
  });
}

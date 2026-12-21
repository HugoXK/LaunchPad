import type { Store, Row } from '../storage/database.js';
import { fail, HttpError } from '../core/security.js';
import { executionDenials } from '../installations/archive.js';
import type { ChannelService } from '../channels/service.js';
import {
  DELIVERY_WEEKLY_REPORT_DEFAULTS,
  normalizeWeeklyReportSchedule,
  weeklyReportAuditResource,
  type DeliveryWeeklyReportSettings,
  type WeeklyReportRunState,
} from './weekly-report.js';

export interface DeliveryWeeklyReportRun {
  id: string;
  repository_id: string;
  period_key: string;
  state: WeeklyReportRunState;
  outbox_id: string | null;
  error_code: string | null;
  attempts: number;
  next_attempt_at: number;
  created_at: number;
  updated_at: number;
}

export interface EligibleWeeklyReportGroup {
  chat_id: string;
  binding_id: string;
  display_name: string;
}

export function mapDeliveryWeeklyReportSettings(row: Row | undefined, repositoryId: string): DeliveryWeeklyReportSettings {
  if (!row) {
    return {
      repository_id: repositoryId,
      enabled: false,
      chat_id: '',
      binding_id: '',
      weekday: DELIVERY_WEEKLY_REPORT_DEFAULTS.weekday,
      send_time: DELIVERY_WEEKLY_REPORT_DEFAULTS.send_time,
      timezone: DELIVERY_WEEKLY_REPORT_DEFAULTS.timezone,
      revision: 0,
      updated_by: null,
      updated_at: null,
    };
  }
  return {
    repository_id: String(row.repository_id),
    enabled: Number(row.enabled) === 1,
    chat_id: String(row.chat_id ?? ''),
    binding_id: String(row.binding_id ?? ''),
    weekday: Number(row.weekday),
    send_time: String(row.send_time),
    timezone: String(row.timezone),
    revision: Number(row.revision ?? 0),
    updated_by: row.updated_by === null || row.updated_by === undefined ? null : String(row.updated_by),
    updated_at: row.updated_at === null || row.updated_at === undefined ? null : Number(row.updated_at),
  };
}

export async function getDeliveryWeeklyReportSettings(store: Store, repositoryId: string): Promise<DeliveryWeeklyReportSettings> {
  const [row] = await store.pg.sql`SELECT * FROM delivery_weekly_report_settings WHERE repository_id=${repositoryId}`;
  return mapDeliveryWeeklyReportSettings(row as Row | undefined, repositoryId);
}

export function mapDeliveryWeeklyReportRun(row: Row): DeliveryWeeklyReportRun {
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    period_key: String(row.period_key),
    state: String(row.state) as WeeklyReportRunState,
    outbox_id: row.outbox_id === null || row.outbox_id === undefined ? null : String(row.outbox_id),
    error_code: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
    attempts: Number(row.attempts ?? 0),
    next_attempt_at: Number(row.next_attempt_at ?? 0),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

export async function getDeliveryWeeklyReportRun(store: Store, repositoryId: string, periodKey: string): Promise<DeliveryWeeklyReportRun | undefined> {
  const [row] = await store.pg.sql`SELECT * FROM delivery_weekly_report_runs WHERE repository_id=${repositoryId} AND period_key=${periodKey}`;
  return row ? mapDeliveryWeeklyReportRun(row as Row) : undefined;
}

export async function listDeliveryWeeklyReportRuns(store: Store, repositoryId: string, limit = 20): Promise<DeliveryWeeklyReportRun[]> {
  const rows = await store.pg.sql`SELECT * FROM delivery_weekly_report_runs WHERE repository_id=${repositoryId} ORDER BY created_at DESC, id DESC LIMIT ${Math.max(1, Math.min(100, limit))}`;
  return rows.map(row => mapDeliveryWeeklyReportRun(row as Row));
}

/** Project enabled plus installation/account availability, matching management command preconditions. */
export async function deliveryWeeklyReportProjectReady(store: Store, repositoryId: string): Promise<string | null> {
  const project = store.directory.project(repositoryId);
  if (!project || !project.enabled) return 'delivery_weekly_report_project_disabled';
  const [state] = await store.pg.sql`SELECT r.account_id, a.credentials,
      EXISTS(SELECT 1 FROM installed_repositories ir WHERE ir.repository_id=r.id AND ir.account_id=r.account_id AND ir.installed) AS installed
    FROM repositories r LEFT JOIN accounts a ON a.id=r.account_id WHERE r.id=${repositoryId}`;
  if (!state || !state.installed || state.credentials === null || state.credentials === undefined) return 'delivery_weekly_report_project_disabled';
  const denied = await executionDenials(store, [{ account_id: String(state.account_id), repository_id: repositoryId }]);
  if (denied.size) return 'delivery_weekly_report_project_disabled';
  return null;
}

interface GroupRow {
  chat_id: string;
  chat_state: string;
  chat_type: string;
  display_name: string;
  binding_id: string | null;
  binding_enabled: number | null;
  binding_chat_id: string | null;
  principal_id: string | null;
  service_role_id: string | null;
}

async function readGroupRow(store: Store, chatId: string): Promise<GroupRow | undefined> {
  const [row] = await store.pg.sql`SELECT h.id AS chat_id, h.state AS chat_state, h.chat_type, h.display_name,
      b.id AS binding_id, b.enabled AS binding_enabled, b.chat_id AS binding_chat_id, b.principal_id, b.service_role_id
    FROM channel_chats h LEFT JOIN channel_service_bindings b ON b.chat_id=h.id WHERE h.id=${chatId}`;
  return row as GroupRow | undefined;
}

/**
 * Checks that the target is still a bound, enabled, active Feishu group that can read the project.
 * Returns a stable delivery-weekly error code (the same codes used by the outbox protection verify).
 */
async function weeklyReportGroupError(store: Store, repositoryId: string, chatId: string, bindingId: string, channels?: ChannelService): Promise<string | null> {
  if (!chatId || !bindingId) return 'delivery_weekly_report_binding_unavailable';
  const row = await readGroupRow(store, chatId);
  if (!row || row.chat_state !== 'active' || row.chat_type !== 'group') return 'delivery_weekly_report_binding_unavailable';
  if (!row.binding_id || row.binding_id !== bindingId || row.binding_chat_id !== chatId || !Number(row.binding_enabled)) {
    return 'delivery_weekly_report_binding_unavailable';
  }
  if (channels) {
    try {
      const binding = await channels.serviceBindings.get(chatId);
      if (!binding || String(binding.id) !== bindingId) return 'delivery_weekly_report_binding_unavailable';
      await channels.serviceBindings.assertUsable(binding);
      await channels.serviceBindings.verifyRole(binding);
      if (!channels.serviceBindings.reachable(binding, repositoryId, ['tasks.read'])) return 'delivery_weekly_report_scope_paused';
    } catch (error) {
      const code = error instanceof HttpError ? error.code : '';
      return code === 'channel_service_scope_paused' ? 'delivery_weekly_report_scope_paused' : 'delivery_weekly_report_binding_unavailable';
    }
  }
  return null;
}

/** Full send-time/pre-save target verification: settings revision, project state and group reachability. */
export async function deliveryWeeklyReportTargetError(
  store: Store,
  repositoryId: string,
  chatId: string,
  bindingId: string,
  channels?: ChannelService,
): Promise<string | null> {
  const projectError = await deliveryWeeklyReportProjectReady(store, repositoryId);
  if (projectError) return projectError;
  return await weeklyReportGroupError(store, repositoryId, chatId, bindingId, channels);
}

/** Feishu groups eligible for this project's weekly report: only bound, enabled, reachable groups. */
export async function listEligibleDeliveryWeeklyReportGroups(
  store: Store,
  repositoryId: string,
  channels?: ChannelService,
): Promise<EligibleWeeklyReportGroup[]> {
  if (await deliveryWeeklyReportProjectReady(store, repositoryId)) return [];
  const rows = await store.pg.sql`SELECT h.id AS chat_id, h.state AS chat_state, h.chat_type, h.display_name,
      b.id AS binding_id, b.enabled AS binding_enabled, b.chat_id AS binding_chat_id, b.principal_id, b.service_role_id
    FROM channel_service_bindings b JOIN channel_chats h ON h.id=b.chat_id
    WHERE h.chat_type='group' ORDER BY h.display_name, b.id`;
  const groups: EligibleWeeklyReportGroup[] = [];
  for (const raw of rows) {
    const row = raw as GroupRow;
    if (!row.binding_id || row.chat_state !== 'active' || !Number(row.binding_enabled)) continue;
    if (await weeklyReportGroupError(store, repositoryId, row.chat_id, row.binding_id, channels)) continue;
    groups.push({ chat_id: row.chat_id, binding_id: row.binding_id, display_name: row.display_name || row.chat_id });
  }
  return groups;
}

export async function deliveryWeeklyReportTargetView(
  store: Store,
  repositoryId: string,
  chatId: string,
  bindingId: string,
  channels?: ChannelService,
): Promise<{ chat_id: string; binding_id: string; display_name: string | null; available: boolean; error_code: string | null }> {
  if (!chatId) return { chat_id: '', binding_id: '', display_name: null, available: false, error_code: 'delivery_weekly_report_chat_required' };
  const row = await readGroupRow(store, chatId);
  const errorCode = await deliveryWeeklyReportTargetError(store, repositoryId, chatId, bindingId, channels);
  return {
    chat_id: chatId,
    binding_id: bindingId,
    display_name: row?.display_name || null,
    available: errorCode === null,
    error_code: errorCode,
  };
}

export interface UpdateDeliveryWeeklyReportInput {
  revision?: number;
  enabled?: boolean;
  chat_id?: string;
  binding_id?: string;
  weekday?: number;
  send_time?: string;
  timezone?: string;
}

/**
 * Saves project weekly report settings under a revision check. Enabling (or changing the target) requires
 * an existing, enabled, active group binding that is reachable for the project.
 */
export async function updateDeliveryWeeklyReportSettings(
  store: Store,
  repositoryId: string,
  input: UpdateDeliveryWeeklyReportInput,
  actorId: string,
  channels: ChannelService | undefined,
  nowMs = Date.now(),
): Promise<DeliveryWeeklyReportSettings> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return fail(400, 'invalid_delivery_weekly_report_settings');
  if (!Number.isSafeInteger(input.revision) || Number(input.revision) < 0) {
    return fail(400, 'invalid_delivery_weekly_report_settings', 'revision');
  }
  return store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'delivery_weekly_report_settings:' + repositoryId}, 0))`;
    const [currentRow] = await sql`SELECT * FROM delivery_weekly_report_settings WHERE repository_id=${repositoryId} FOR UPDATE`;
    const current = mapDeliveryWeeklyReportSettings(currentRow as Row | undefined, repositoryId);
    if (Number(input.revision) !== current.revision) {
      return fail(409, 'delivery_weekly_report_revision_conflict', 'revision', { current_revision: current.revision });
    }
    const schedule = normalizeWeeklyReportSchedule({
      weekday: input.weekday ?? current.weekday,
      send_time: input.send_time ?? current.send_time,
      timezone: input.timezone ?? current.timezone,
    });
    const enabled = input.enabled === undefined ? current.enabled : input.enabled;
    if (typeof enabled !== 'boolean') return fail(400, 'invalid_delivery_weekly_report_settings', 'enabled');
    const chatId = input.chat_id === undefined ? current.chat_id : String(input.chat_id ?? '').trim();
    let bindingId = '';
    if (chatId) {
      const binding = await sql`SELECT id FROM channel_service_bindings WHERE chat_id=${chatId}`;
      bindingId = binding[0] ? String(binding[0].id) : '';
      if (input.binding_id !== undefined && String(input.binding_id) !== bindingId) {
        return fail(409, 'delivery_weekly_report_binding_unavailable');
      }
    } else if (input.binding_id !== undefined && String(input.binding_id) !== '') {
      return fail(409, 'delivery_weekly_report_binding_unavailable');
    }
    if (enabled) {
      if (!chatId || !bindingId) return fail(409, 'delivery_weekly_report_binding_unavailable');
      const targetError = await deliveryWeeklyReportTargetError(store, repositoryId, chatId, bindingId, channels);
      if (targetError) return fail(targetError === 'delivery_weekly_report_scope_paused' ? 403 : 409, targetError);
    }
    const nextRevision = current.revision + 1;
    await sql`INSERT INTO delivery_weekly_report_settings
        (repository_id, enabled, chat_id, binding_id, weekday, send_time, timezone, revision, updated_by, updated_at)
      VALUES (${repositoryId}, ${enabled ? 1 : 0}, ${chatId}, ${bindingId}, ${schedule.weekday}, ${schedule.send_time}, ${schedule.timezone}, ${nextRevision}, ${actorId}, ${nowMs})
      ON CONFLICT (repository_id) DO UPDATE SET
        enabled=excluded.enabled, chat_id=excluded.chat_id, binding_id=excluded.binding_id,
        weekday=excluded.weekday, send_time=excluded.send_time, timezone=excluded.timezone,
        revision=excluded.revision, updated_by=excluded.updated_by, updated_at=excluded.updated_at`;
    store.audit(
      actorId,
      'delivery_weekly_report.settings_updated',
      `enabled=${enabled} weekday=${schedule.weekday} send_time=${schedule.send_time} timezone=${schedule.timezone} chat=${chatId || '-'} revision=${nextRevision}`,
      repositoryId,
    );
    return mapDeliveryWeeklyReportSettings({
      repository_id: repositoryId, enabled: enabled ? 1 : 0, chat_id: chatId, binding_id: bindingId,
      weekday: schedule.weekday, send_time: schedule.send_time, timezone: schedule.timezone,
      revision: nextRevision, updated_by: actorId, updated_at: nowMs,
    } as Row, repositoryId);
  });
}

/**
 * Called by the channel outbox pipeline when a delivery_weekly_report outbox row succeeds or fails/blocks:
 * updates the single run row bound to that outbox and writes the run-state audit entry.
 */
export async function recordDeliveryWeeklyReportOutcome(
  store: Store,
  outboxId: string,
  outcome: 'sent' | 'failed' | 'blocked',
  errorCode: string | null,
): Promise<DeliveryWeeklyReportRun | null> {
  const [row] = await store.pg.sql`SELECT * FROM delivery_weekly_report_runs WHERE outbox_id=${outboxId} ORDER BY created_at DESC LIMIT 1`;
  if (!row) return null;
  const run = mapDeliveryWeeklyReportRun(row as Row);
  // An empty-state report keeps state empty_data after delivery; other successful sends become sent.
  const nextState: WeeklyReportRunState = outcome === 'sent' && run.state === 'empty_data' ? 'empty_data' : outcome;
  const nextError = outcome === 'sent' ? null : (errorCode ?? run.error_code);
  await store.pg.sql`UPDATE delivery_weekly_report_runs SET state=${nextState}, error_code=${nextError}, updated_at=${Date.now()} WHERE id=${run.id}`;
  store.audit('system', `delivery_weekly_report.run.${outcome}`, weeklyReportAuditResource(run.repository_id, run.period_key, outboxId), run.repository_id);
  return { ...run, state: nextState, error_code: nextError };
}

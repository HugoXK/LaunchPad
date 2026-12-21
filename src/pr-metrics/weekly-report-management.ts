import type { Store } from '../storage/database.js';
import type { ActorContext } from '../identity/authorization.js';
import { fail, type Json } from '../core/security.js';
import { weeklyReportPeriod } from './weekly-report.js';
import {
  deliveryWeeklyReportTargetView,
  getDeliveryWeeklyReportSettings,
  listDeliveryWeeklyReportRuns,
  listEligibleDeliveryWeeklyReportGroups,
  updateDeliveryWeeklyReportSettings,
  type UpdateDeliveryWeeklyReportInput,
} from './weekly-report-storage.js';
import type { DeliveryWeeklyReportWorker } from './weekly-report-worker.js';

export async function buildDeliveryWeeklyReportView(
  store: Store,
  repositoryId: string,
  projectRevision: string,
  worker?: DeliveryWeeklyReportWorker,
  nowMs = Date.now(),
): Promise<Json> {
  const settings = await getDeliveryWeeklyReportSettings(store, repositoryId);
  const [groups, target] = await Promise.all([
    listEligibleDeliveryWeeklyReportGroups(store, repositoryId, worker?.channels),
    deliveryWeeklyReportTargetView(store, repositoryId, settings.chat_id, settings.binding_id, worker?.channels),
  ]);
  let period: ReturnType<typeof weeklyReportPeriod> | null = null;
  try { period = weeklyReportPeriod(nowMs, settings); } catch { period = null; }
  const runs = await listDeliveryWeeklyReportRuns(store, repositoryId, 20);
  return {
    project_id: repositoryId,
    revision: projectRevision,
    settings: {
      enabled: settings.enabled,
      chat_id: settings.chat_id,
      binding_id: settings.binding_id,
      weekday: settings.weekday,
      send_time: settings.send_time,
      timezone: settings.timezone,
      revision: settings.revision,
      updated_by: settings.updated_by,
      updated_at: settings.updated_at,
    },
    target,
    groups,
    current_period: period ? {
      period_key: period.period_key,
      occurrence_at: new Date(period.occurrence_at).toISOString(),
      next_run_at: new Date(period.next_occurrence_at).toISOString(),
      due: period.due,
    } : null,
    recent_runs: runs,
    worker_available: Boolean(worker),
    configuration_url: `#/projects/${repositoryId}/schedules`,
  } as unknown as Json;
}

export async function runDeliveryWeeklyReportManagementQuery(
  store: Store,
  _actor: ActorContext,
  operation: string,
  projectId: string,
  args: Record<string, unknown>,
  revision: string,
  worker?: DeliveryWeeklyReportWorker,
): Promise<Json> {
  if (operation === 'get_delivery_weekly_report') {
    const limit = Math.max(1, Math.min(100, Number(args.limit ?? 20) || 20));
    const view = await buildDeliveryWeeklyReportView(store, projectId, revision, worker);
    const runs = await listDeliveryWeeklyReportRuns(store, projectId, limit);
    return { ...(view as Record<string, unknown>), recent_runs: runs } as unknown as Json;
  }
  return fail(400, 'unknown_management_query');
}

export async function executeDeliveryWeeklyReportManagementCommand(
  store: Store,
  actor: ActorContext,
  operation: string,
  projectId: string,
  args: Record<string, unknown>,
  worker?: DeliveryWeeklyReportWorker,
): Promise<Json> {
  if (operation === 'delivery_weekly_report.update') {
    if (args.revision === undefined || !Number.isSafeInteger(args.revision) || Number(args.revision) < 0) {
      return fail(400, 'invalid_delivery_weekly_report_settings', 'revision');
    }
    const input: UpdateDeliveryWeeklyReportInput = { revision: Number(args.revision) };
    if (args.enabled !== undefined) {
      if (typeof args.enabled !== 'boolean') return fail(400, 'invalid_delivery_weekly_report_settings', 'enabled');
      input.enabled = args.enabled;
    }
    if (args.chat_id !== undefined) {
      if (typeof args.chat_id !== 'string') return fail(400, 'invalid_delivery_weekly_report_settings', 'chat_id');
      input.chat_id = args.chat_id;
    }
    if (args.binding_id !== undefined) {
      if (typeof args.binding_id !== 'string') return fail(400, 'invalid_delivery_weekly_report_settings', 'binding_id');
      input.binding_id = args.binding_id;
    }
    if (args.weekday !== undefined) {
      if (typeof args.weekday !== 'number') return fail(400, 'invalid_delivery_weekly_report_settings', 'weekday');
      input.weekday = args.weekday;
    }
    if (args.send_time !== undefined) {
      if (typeof args.send_time !== 'string') return fail(400, 'invalid_delivery_weekly_report_settings', 'send_time');
      input.send_time = args.send_time;
    }
    if (args.timezone !== undefined) {
      if (typeof args.timezone !== 'string') return fail(400, 'invalid_delivery_weekly_report_settings', 'timezone');
      input.timezone = args.timezone;
    }
    const settings = await updateDeliveryWeeklyReportSettings(store, projectId, input, actor.principal_id, worker?.channels);
    return {
      saved: true,
      settings: {
        enabled: settings.enabled,
        chat_id: settings.chat_id,
        binding_id: settings.binding_id,
        weekday: settings.weekday,
        send_time: settings.send_time,
        timezone: settings.timezone,
        revision: settings.revision,
        updated_by: settings.updated_by,
        updated_at: settings.updated_at,
      },
      configuration_url: `#/projects/${projectId}/schedules`,
    } as unknown as Json;
  }

  if (operation === 'delivery_weekly_report.send_now') {
    if (!worker) return fail(409, 'delivery_weekly_report_worker_unavailable');
    const result = await worker.sendNow(projectId, actor.principal_id);
    return {
      queued: result.queued,
      already_queued: result.already_queued,
      empty: result.empty,
      error_code: result.error_code,
      period_key: result.run.period_key,
      outbox_id: result.run.outbox_id,
      run: result.run,
      configuration_url: `#/projects/${projectId}/schedules`,
    } as unknown as Json;
  }

  return fail(409, operation.replaceAll('.', '_') + '_not_registered');
}

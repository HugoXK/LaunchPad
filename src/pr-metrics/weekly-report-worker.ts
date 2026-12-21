import type { Store } from '../storage/database.js';
import { fail, randomId } from '../core/security.js';
import { channelGet } from '../channels/repo.js';
import type { ChannelService } from '../channels/service.js';
import { loadSanitizedDeliveryHealth, type SanitizedDeliveryHealth } from './delivery-health.js';
import {
  DELIVERY_WEEKLY_REPORT_DEFAULTS,
  weeklyReportAuditResource,
  weeklyReportOutboxKey,
  weeklyReportPeriod,
  weeklyReportProtection,
  renderWeeklyReport,
  type DeliveryWeeklyReportSettings,
  type WeeklyReportRunState,
} from './weekly-report.js';
import {
  deliveryWeeklyReportTargetError,
  getDeliveryWeeklyReportRun,
  getDeliveryWeeklyReportSettings,
  mapDeliveryWeeklyReportRun,
  mapDeliveryWeeklyReportSettings,
  recordDeliveryWeeklyReportOutcome,
  type DeliveryWeeklyReportRun,
} from './weekly-report-storage.js';

export const DELIVERY_WEEKLY_REPORT_SNAPSHOT_FAILED = 'delivery_weekly_report_snapshot_failed';
const DEFAULT_TICK_MS = 60_000;

export interface DeliveryWeeklyReportWorkerOptions {
  clock?: () => number;
  tickIntervalMs?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
  loadHealth?: (store: Store, repositoryId: string, nowMs: number) => Promise<SanitizedDeliveryHealth>;
}

export interface DeliveryWeeklyReportSendResult {
  run: DeliveryWeeklyReportRun;
  queued: boolean;
  empty: boolean;
  already_queued: boolean;
  error_code: string | null;
}

/**
 * Deterministic project-level Feishu delivery weekly report worker (#42 4b).
 *
 * Scheduling is database-backed: the period key (the local Monday date) plus the unique run key
 * (repository_id, period_key) and outbox idempotency key delivery-weekly:<repoId>:<period_key> make
 * concurrent ticks and restarts at-most-once. Message content comes only from the public-board
 * sanitized delivery health projection; generation never calls a model.
 */
export class DeliveryWeeklyReportWorker {
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  private pendingWake = false;
  private closing = false;
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;
  private readonly loadHealth: (store: Store, repositoryId: string, nowMs: number) => Promise<SanitizedDeliveryHealth>;

  constructor(readonly store: Store, readonly channels?: ChannelService, options: DeliveryWeeklyReportWorkerOptions = {}) {
    this.now = options.clock ?? (() => Date.now());
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_MS;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DELIVERY_WEEKLY_REPORT_DEFAULTS.max_attempts);
    this.retryBaseMs = Math.max(0, options.retryBaseMs ?? DELIVERY_WEEKLY_REPORT_DEFAULTS.retry_base_ms);
    this.loadHealth = options.loadHealth ?? ((store, repositoryId, nowMs) => loadSanitizedDeliveryHealth(store, repositoryId, { nowMs }));
  }

  start(): void {
    if (this.timer || this.closing) return;
    this.timer = setInterval(() => { void this.tick().catch(error => console.error('[delivery-weekly-report] tick failed:', error)); }, this.tickIntervalMs);
    this.timer.unref?.();
    void this.tick().catch(error => console.error('[delivery-weekly-report] tick failed:', error));
  }

  wake(): void {
    if (this.closing) return;
    if (this.active) { this.pendingWake = true; return; }
    void this.tick().catch(error => console.error('[delivery-weekly-report] tick failed:', error));
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    await this.active;
  }

  async tick(): Promise<void> {
    if (this.closing) return;
    if (this.active) return this.active;
    const run = (async () => {
      do {
        this.pendingWake = false;
        await this.work();
      } while (this.pendingWake && !this.closing);
    })().finally(() => { this.active = undefined; });
    this.active = run;
    return run;
  }

  private async work(): Promise<void> {
    const nowMs = this.now();
    await this.reconcileRuns();
    const rows = await this.store.pg.sql`SELECT * FROM delivery_weekly_report_settings WHERE enabled=1 ORDER BY repository_id`;
    for (const raw of rows) {
      if (this.closing) return;
      const settings = mapDeliveryWeeklyReportSettings(raw as never, String(raw.repository_id));
      try {
        const period = weeklyReportPeriod(nowMs, settings);
        if (!period.due) continue;
        await this.runPeriod(settings, period.period_key, { manual: false, actorId: 'system' }, nowMs);
      } catch (error) {
        // One project's bad schedule/settings must not block others; stable state stays observable in the run row.
        const code = error instanceof Error ? error.message : String(error);
        console.error('[delivery-weekly-report] project failed:', settings.repository_id, code);
      }
    }
  }

  /**
   * Moves queued runs to their final state from the outbox ledger: sent for delivered, blocked for a failed
   * protection recheck (binding/scope/project/config changed), failed for exhausted delivery attempts. Runs on
   * every scheduled tick, independent of whether the project is still enabled, so a dropped outbox is recorded
   * exactly once in the run row and audit.
   */
  async reconcileRuns(): Promise<void> {
    const rows = await this.store.pg.sql`SELECT o.id AS outbox_id, o.state AS outbox_state, o.last_error AS outbox_last_error
      FROM delivery_weekly_report_runs r JOIN channel_outbox o ON o.id=r.outbox_id
      WHERE r.state IN ('queued','empty_data') AND o.state IN ('sent','failed')`;
    for (const raw of rows) {
      const outboxId = String(raw.outbox_id);
      if (raw.outbox_state === 'sent') {
        await recordDeliveryWeeklyReportOutcome(this.store, outboxId, 'sent', null);
      } else {
        const code = raw.outbox_last_error === null || raw.outbox_last_error === undefined ? null : String(raw.outbox_last_error);
        const blocked = code !== null && code.startsWith('delivery_weekly_report_');
        await recordDeliveryWeeklyReportOutcome(this.store, outboxId, blocked ? 'blocked' : 'failed', code);
      }
    }
  }

  /** Explicit manual send of the current period (management command delivery_weekly_report.send_now). */
  async sendNow(repositoryId: string, actorId: string): Promise<DeliveryWeeklyReportSendResult> {
    if (!this.channels) return fail(409, 'delivery_weekly_report_worker_unavailable');
    const settings = await getDeliveryWeeklyReportSettings(this.store, repositoryId);
    if (!settings.enabled) return fail(409, 'delivery_weekly_report_disabled');
    if (!settings.chat_id || !settings.binding_id) return fail(409, 'delivery_weekly_report_binding_unavailable');
    const nowMs = this.now();
    const period = weeklyReportPeriod(nowMs, settings);
    const result = await this.runPeriod(settings, period.period_key, { manual: true, actorId }, nowMs, true);
    this.store.audit(actorId, 'delivery_weekly_report.send_now', weeklyReportAuditResource(repositoryId, period.period_key, result.run.outbox_id), repositoryId);
    return result;
  }

  /**
   * Generates and queues one period. With `throwOnFailure` (manual send_now), snapshot errors propagate;
   * scheduled ticks record the stable failure code and bounded retry state instead.
   */
  private async runPeriod(
    settings: DeliveryWeeklyReportSettings,
    periodKey: string,
    mode: { manual: boolean; actorId: string },
    nowMs: number,
    throwOnFailure = false,
  ): Promise<DeliveryWeeklyReportSendResult> {
    if (!this.channels) return fail(409, 'delivery_weekly_report_worker_unavailable');
    const repositoryId = settings.repository_id;
    const existing = await getDeliveryWeeklyReportRun(this.store, repositoryId, periodKey);
    if (!mode.manual) {
      if (existing) {
        const retryable = existing.state === 'failed' && existing.error_code === DELIVERY_WEEKLY_REPORT_SNAPSHOT_FAILED
          && existing.attempts < this.maxAttempts && existing.next_attempt_at <= nowMs;
        if (!retryable) return { run: existing, queued: false, empty: false, already_queued: existing.state === 'queued', error_code: existing.error_code };
      }
    } else if (existing) {
      if (existing.state === 'sent' || existing.state === 'empty_data') {
        return fail(409, 'delivery_weekly_report_already_sent');
      }
      if (existing.state === 'queued') {
        return { run: existing, queued: false, empty: false, already_queued: true, error_code: existing.error_code };
      }
    }

    let health: SanitizedDeliveryHealth;
    try {
      health = await this.loadHealth(this.store, repositoryId, nowMs);
    } catch {
      const run = await this.recordSnapshotFailure(settings, periodKey, nowMs, mode, existing);
      if (mode.manual && throwOnFailure) return fail(503, DELIVERY_WEEKLY_REPORT_SNAPSHOT_FAILED);
      return { run: run ?? existing ?? (await getDeliveryWeeklyReportRun(this.store, repositoryId, periodKey))!, queued: false, empty: false, already_queued: false, error_code: DELIVERY_WEEKLY_REPORT_SNAPSHOT_FAILED };
    }
    const report = renderWeeklyReport({ full_name: health.full_name, generated_at: new Date(nowMs).toISOString(), health: health.health });

    const claim = await this.claimRun(settings, periodKey, nowMs, mode.manual);
    if (!claim.claim) {
      const run = claim.run ?? existing;
      if (!run) return fail(409, 'delivery_weekly_report_already_sent');
      if (mode.manual && (run.state === 'sent' || run.state === 'empty_data')) return fail(409, 'delivery_weekly_report_already_sent');
      return { run, queued: false, empty: run.state === 'empty_data', already_queued: run.state === 'queued', error_code: run.error_code };
    }
    const run = claim.run!;
    const protections = weeklyReportProtection({
      repository_id: repositoryId, chat_id: settings.chat_id, binding_id: settings.binding_id,
      period_key: periodKey, config_revision: settings.revision,
    });
    const targetError = await deliveryWeeklyReportTargetError(this.store, repositoryId, settings.chat_id, settings.binding_id, this.channels);
    const chat = targetError ? undefined : await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?', settings.chat_id);
    if (targetError || !chat) {
      const blocked = await this.markRunBlocked(run, targetError ?? 'delivery_weekly_report_binding_unavailable', nowMs, mode.actorId);
      return { run: blocked, queued: false, empty: report.empty, already_queued: false, error_code: blocked.error_code };
    }
    const key = weeklyReportOutboxKey(repositoryId, periodKey);
    const source = `delivery-weekly:${repositoryId}:${periodKey}`;
    const queued = await this.channels.postWeeklyReport(chat, report.text, key, source, protections);
    if (queued.already_sent) {
      const sent = await this.markRunState(run, 'sent', null, nowMs);
      if (mode.manual && throwOnFailure) return fail(409, 'delivery_weekly_report_already_sent');
      return { run: sent, queued: false, empty: false, already_queued: false, error_code: null };
    }
    const state: WeeklyReportRunState = report.empty ? 'empty_data' : 'queued';
    const [updated] = await this.store.pg.sql`UPDATE delivery_weekly_report_runs SET state=${state}, outbox_id=${queued.id}, error_code=NULL, updated_at=${nowMs} WHERE id=${run.id} RETURNING *`;
    const saved = mapDeliveryWeeklyReportRun(updated as never);
    this.store.audit(mode.actorId, `delivery_weekly_report.run.${state}`, weeklyReportAuditResource(repositoryId, periodKey, queued.id), repositoryId);
    return { run: saved, queued: true, empty: report.empty, already_queued: false, error_code: null };
  }

  /**
   * Claims (or creates) the single run row for a period. A concurrent tick blocks on the row lock and then
   * sees the claimed state, so only one outbox message is ever queued for delivery-weekly:<repo>:<period>.
   */
  private async claimRun(
    settings: DeliveryWeeklyReportSettings,
    periodKey: string,
    nowMs: number,
    manual: boolean,
  ): Promise<{ claim: boolean; run?: DeliveryWeeklyReportRun }> {
    return this.store.pg.transaction(async sql => {
      const [row] = await sql`SELECT * FROM delivery_weekly_report_runs WHERE repository_id=${settings.repository_id} AND period_key=${periodKey} FOR UPDATE`;
      if (!row) {
        const id = randomId();
        const [inserted] = await sql`INSERT INTO delivery_weekly_report_runs
            (id, repository_id, period_key, state, outbox_id, error_code, attempts, next_attempt_at, created_at, updated_at)
          VALUES (${id}, ${settings.repository_id}, ${periodKey}, 'queued', NULL, NULL, 0, 0, ${nowMs}, ${nowMs})
          ON CONFLICT (repository_id, period_key) DO NOTHING RETURNING *`;
        return inserted ? { claim: true, run: mapDeliveryWeeklyReportRun(inserted as never) } : { claim: false };
      }
      const run = mapDeliveryWeeklyReportRun(row as never);
      if (manual) {
        if (run.state === 'sent' || run.state === 'empty_data') return fail(409, 'delivery_weekly_report_already_sent');
        if (run.state !== 'failed' && run.state !== 'blocked') return { claim: false, run };
      } else {
        const retryable = run.state === 'failed' && run.error_code === DELIVERY_WEEKLY_REPORT_SNAPSHOT_FAILED
          && run.attempts < this.maxAttempts && run.next_attempt_at <= nowMs;
        if (!retryable) return { claim: false, run };
      }
      const [updated] = await sql`UPDATE delivery_weekly_report_runs SET state='queued', error_code=NULL, updated_at=${nowMs} WHERE id=${run.id} RETURNING *`;
      return { claim: true, run: mapDeliveryWeeklyReportRun(updated as never) };
    });
  }

  private async recordSnapshotFailure(
    settings: DeliveryWeeklyReportSettings,
    periodKey: string,
    nowMs: number,
    mode: { manual: boolean; actorId: string },
    existing: DeliveryWeeklyReportRun | undefined,
  ): Promise<DeliveryWeeklyReportRun | null> {
    const saved = await this.store.pg.transaction(async sql => {
      const [row] = await sql`SELECT * FROM delivery_weekly_report_runs WHERE repository_id=${settings.repository_id} AND period_key=${periodKey} FOR UPDATE`;
      if (row) {
        const run = mapDeliveryWeeklyReportRun(row as never);
        if (mode.manual) {
          if (run.state === 'sent' || run.state === 'empty_data') return fail(409, 'delivery_weekly_report_already_sent');
          if (run.state === 'queued') return null;
        } else {
          const retryable = run.state === 'failed' && run.error_code === DELIVERY_WEEKLY_REPORT_SNAPSHOT_FAILED
            && run.attempts < this.maxAttempts && run.next_attempt_at <= nowMs;
          if (!retryable) return null;
        }
        const attempts = run.attempts + 1;
        const nextAttemptAt = attempts >= this.maxAttempts && !mode.manual ? 0 : nowMs + this.retryBaseMs * 2 ** Math.max(0, attempts - 1);
        const [updated] = await sql`UPDATE delivery_weekly_report_runs SET state='failed', error_code=${DELIVERY_WEEKLY_REPORT_SNAPSHOT_FAILED},
            attempts=${attempts}, next_attempt_at=${nextAttemptAt}, updated_at=${nowMs} WHERE id=${run.id} RETURNING *`;
        return mapDeliveryWeeklyReportRun(updated as never);
      }
      const attempts = 1;
      const nextAttemptAt = nowMs + this.retryBaseMs * 2 ** Math.max(0, attempts - 1);
      const id = randomId();
      const [inserted] = await sql`INSERT INTO delivery_weekly_report_runs
          (id, repository_id, period_key, state, outbox_id, error_code, attempts, next_attempt_at, created_at, updated_at)
        VALUES (${id}, ${settings.repository_id}, ${periodKey}, 'failed', NULL, ${DELIVERY_WEEKLY_REPORT_SNAPSHOT_FAILED}, ${attempts}, ${nextAttemptAt}, ${nowMs}, ${nowMs})
        ON CONFLICT (repository_id, period_key) DO NOTHING RETURNING *`;
      return inserted ? mapDeliveryWeeklyReportRun(inserted as never) : null;
    });
    if (saved) {
      this.store.audit(mode.actorId, 'delivery_weekly_report.run.failed', weeklyReportAuditResource(settings.repository_id, periodKey, null), settings.repository_id);
      return saved;
    }
    return existing ?? null;
  }

  private async markRunBlocked(run: DeliveryWeeklyReportRun, errorCode: string, nowMs: number, actorId: string): Promise<DeliveryWeeklyReportRun> {
    const saved = await this.markRunState(run, 'blocked', errorCode, nowMs);
    this.store.audit(actorId, 'delivery_weekly_report.run.blocked', weeklyReportAuditResource(run.repository_id, run.period_key, run.outbox_id), run.repository_id);
    return saved;
  }

  private async markRunState(run: DeliveryWeeklyReportRun, state: WeeklyReportRunState, errorCode: string | null, nowMs: number): Promise<DeliveryWeeklyReportRun> {
    const [updated] = await this.store.pg.sql`UPDATE delivery_weekly_report_runs SET state=${state}, error_code=${errorCode}, updated_at=${nowMs} WHERE id=${run.id} RETURNING *`;
    return mapDeliveryWeeklyReportRun(updated as never);
  }
}

import type { Store } from '../../storage/database.js';
import { runQualityInspection } from './service.js';

/**
 * Daily background inspection for #48 S2. It only advances shadow records, audits and queues escape candidates; no
 * approval policy is enforced unless a human explicitly promotes a risk type. Default 24h after a 10 minute startup delay.
 */
export class ApprovalTighteningWorker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private initial: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopped = false;
  private readonly intervalMs: number;
  private readonly initialDelayMs: number;

  constructor(
    private readonly store: Store,
    options: { intervalMs?: number; initialDelayMs?: number; now?: () => Date } = {},
  ) {
    this.intervalMs = Math.max(60_000, options.intervalMs ?? 24 * 60 * 60_000);
    this.initialDelayMs = Math.max(0, options.initialDelayMs ?? 10 * 60_000);
    this.now = options.now ?? (() => new Date());
  }

  private readonly now: () => Date;

  start(): void {
    if (this.stopped) return;
    this.initial = setTimeout(() => void this.tick(), this.initialDelayMs);
    this.initial.unref?.();
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.initial) { clearTimeout(this.initial); this.initial = null; }
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  async tick(): Promise<void> {
    if (this.stopped || this.running) return;
    this.running = true;
    try {
      const rows = await this.store.pg.sql`SELECT id FROM repositories ORDER BY id ASC`;
      for (const row of rows) {
        if (this.stopped) break;
        try {
          await runQualityInspection(this.store, String(row.id), { now: this.now() });
        } catch (error) {
          console.error(`[approval-tightening] inspection failed for ${String(row.id)}:`, error);
        }
      }
    } catch (error) {
      console.error('[approval-tightening] inspection tick failed:', error);
    } finally {
      this.running = false;
    }
  }
}

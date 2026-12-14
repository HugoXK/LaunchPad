import type { Store, Row } from '../storage/database.js';
import { randomId, fail } from '../core/security.js';
import { traceEvent } from './trace.js';
import { insertTaskLog } from '../storage/payloads.js';
import { oldRow } from './repo/shape.js';
import { taskEventSubscriptionsDetail, scheduledWakeups, isScheduledWakeup, type EventSubscriptionView } from './event-subscriptions.js';

// A scheduled wakeup is an event subscription with no event filter: the same row that already wakes a task on a
// webhook or on its timeout carries the timer, so the queue, the trace and the console keep one mechanism (#39).
// It never bypasses a human decision: only a parked task can be arranged, and a terminal task's timer dies with it.

export const taskWakeupMinSeconds = 60;
export const taskWakeupMaxSeconds = 30 * 86400;
export const taskWakeupNoteMax = 2000;
/** The states a person may still resume from: the task is parked and nothing else is deciding for it. */
export const taskWakeupStatuses = ['paused', 'waiting_event'] as const;

export interface TaskWakeupInput {
  at?: unknown;
  in_seconds?: unknown;
  note?: unknown;
}

export interface TaskWakeupResult {
  wakeup: EventSubscriptionView;
  /** Where the task was before the arrangement, and where a cancel put it back; null when it was not restored. */
  previous_status: string | null;
}

/** The one predicate that tells a timer apart from a webhook subscription, shared by the console and the backend. */
export { isScheduledWakeup as isWakeupSubscription };

/** Resolve the arranged instant, refusing anything a person could not have meant: past, absent or beyond 30 days. */
export function taskWakeupAt(input: TaskWakeupInput, now = Date.now()): number {
  const hasAt = input.at !== undefined && input.at !== null && input.at !== '';
  const hasIn = input.in_seconds !== undefined && input.in_seconds !== null && input.in_seconds !== '';
  // Exactly one of the two: two clocks would make the later value silently win.
  if (hasAt === hasIn) fail(400, 'invalid_task_wakeup', hasAt ? 'in_seconds' : 'at');
  let at: number;
  if (hasIn) {
    const seconds = Number(input.in_seconds);
    if (!Number.isSafeInteger(seconds)) fail(400, 'invalid_task_wakeup', 'in_seconds');
    at = now + seconds * 1000;
  } else {
    at = typeof input.at === 'string' ? Date.parse(input.at) : NaN;
  }
  if (!Number.isFinite(at)) fail(400, 'invalid_task_wakeup', hasIn ? 'in_seconds' : 'at');
  if (at < now + taskWakeupMinSeconds * 1000) fail(400, 'invalid_task_wakeup', hasIn ? 'in_seconds' : 'at', { minimum_seconds: taskWakeupMinSeconds });
  if (at > now + taskWakeupMaxSeconds * 1000) fail(400, 'invalid_task_wakeup', hasIn ? 'in_seconds' : 'at', { maximum_seconds: taskWakeupMaxSeconds });
  return at;
}

function wakeupNote(input: TaskWakeupInput): string {
  const note = input.note;
  if (note === undefined || note === null) return '';
  if (typeof note !== 'string' || note.length > taskWakeupNoteMax || note.includes('\0')) {
    fail(400, 'invalid_task_wakeup', 'note', { maximum_length: taskWakeupNoteMax });
  }
  return (note as string).trim();
}

/** Park the task and register the timer in one transaction: a task can never wait on a wakeup that was not written. */
export async function scheduleTaskWakeup(store: Store, task: Row, input: TaskWakeupInput, actor: string, now = Date.now()): Promise<TaskWakeupResult> {
  const status = String(task.status);
  if (!(taskWakeupStatuses as readonly string[]).includes(status)) fail(409, 'task_not_wakeable', 'status', { status });
  const at = taskWakeupAt(input, now), note = wakeupNote(input), atDate = new Date(now), id = randomId();
  const hints = {
    scheduled: true,
    previous_status: status,
    previous_error_code: task.error_code ? String(task.error_code) : null,
  };
  await store.pg.transaction(async sql => {
    // Every arrangement of this task serialises on its row, so a second request sees the first timer here and the
    // task never ends up waiting on two of them.
    await sql`SELECT 1 FROM tasks WHERE id=${String(task.id)} FOR UPDATE`;
    const duplicate = (await scheduledWakeups(store, String(task.id), sql))[0];
    if (duplicate) fail(409, 'task_wakeup_exists', 'wakeup', { wakeup_id: duplicate.id, wake_at: duplicate.timeout_at });
    const [moved] = await sql`UPDATE tasks SET status='waiting_event', claim_token=NULL, updated_at=${atDate}
      WHERE id=${String(task.id)} AND status=${status} RETURNING *`;
    if (!moved) fail(409, 'task_not_wakeable', 'status');
    await sql`INSERT INTO event_subscriptions(id,repository_id,task_id,events,hints,note,state,timeout_at,created_by,created_at,updated_at)
      VALUES(${id},${String(task.repository_id)},${String(task.id)},'[]',${JSON.stringify(hints)},${note},'active',${at},${actor},${atDate},${atDate})`;
    await traceEvent(store, String(task.id), 'task_wakeup_scheduled', { wakeup_id: id, wake_at: at, note: note || null, previous_status: status }, null, actor);
    await insertTaskLog(store, oldRow(moved!), JSON.stringify({
      type: 'task_wakeup_scheduled',
      wakeup_id: id,
      wake_at: new Date(at).toISOString(),
      note: note || null,
    }));
  });
  const wakeup = (await taskEventSubscriptionsDetail(store, String(task.id))).find(sub => sub.id === id);
  if (!wakeup) fail(500, 'task_wakeup_not_written');
  return { wakeup: wakeup!, previous_status: status };
}

/** Withdraw the timer, and put the task back where the person found it when nothing else is still waiting on it. */
export async function cancelTaskWakeup(store: Store, taskId: string, actor: string, reason?: string, now = Date.now()): Promise<TaskWakeupResult> {
  const timer = (await scheduledWakeups(store, taskId))[0];
  if (!timer) fail(404, 'task_wakeup_not_found');
  const wakeReason = actor.startsWith('user:') ? 'operator_cancelled' : 'agent_cancelled';
  const at = new Date(now);
  // Only the states this module parks a task in are restored; a hand-written hint can never revive an arbitrary status.
  const previous: string = timer!.hints.previous_status === 'waiting_event' ? 'waiting_event' : 'paused';
  const restored = await store.pg.transaction(async sql => {
    await sql`SELECT 1 FROM tasks WHERE id=${taskId} FOR UPDATE`;
    await sql`UPDATE event_subscriptions SET state='cancelled', wake_reason=${wakeReason}, updated_at=${at}, resolved_at=${at}
      WHERE id=${timer!.id} AND state='active'`;
    const [task] = await sql`SELECT status FROM tasks WHERE id=${taskId}`;
    const stillWaiting = (await sql`SELECT 1 FROM event_subscriptions WHERE task_id=${taskId} AND state='active' LIMIT 1`).length > 0;
    // A webhook subscription is still the reason this task waits: leave it in waiting_event instead of reviving it.
    if (!task || String(task.status) !== 'waiting_event' || stillWaiting) {
      await traceEvent(store, taskId, 'task_wakeup_cancelled', { wakeup_id: timer!.id, reason: reason ?? null, restored_status: null }, null, actor);
      return null;
    }
    const put = await sql`UPDATE tasks SET status=${previous}, error_code=${timer!.hints.previous_error_code ?? null}, updated_at=${at}
      WHERE id=${taskId} AND status='waiting_event'`;
    const putBack = put.count ? previous : null;
    await traceEvent(store, taskId, 'task_wakeup_cancelled', { wakeup_id: timer!.id, reason: reason ?? null, restored_status: putBack }, null, actor);
    return putBack;
  });
  const wakeup = (await taskEventSubscriptionsDetail(store, taskId)).find(view => view.id === timer!.id);
  return { wakeup: wakeup ?? timer!, previous_status: restored };
}

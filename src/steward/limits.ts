import postgres from 'postgres';
import type { Queryable } from '../db/database.js';
import type { Row } from '../storage/database.js';
import type { StewardRequest } from './authorizations.js';

/**
 * How much the steward may do (#47). The numbers are the signed defaults; a project may get its own later.
 * Every budget is counted from the ledger each time it is read, so a row written a moment ago counts at once. Nothing is
 * kept apart from the ledger: there is no counter that could drift from it.
 */
export const STEWARD_BUDGETS = {
  /** Pushes one repository gets in any hour. */
  repository_pushes_per_hour: 10,
  /** Actions one pull request gets in any day. */
  pull_request_actions_per_day: 6,
  /** Failed actions in a row on one pull request after which the steward leaves it alone until a person resumes it. */
  consecutive_failures: 3,
} as const;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * How long a push waits for the lock of its repository's hour (#572). The lock is held only while the hour is counted and the
 * row of one push is written, so a wait this long means something is wrong; the push is then refused rather than made
 * without knowing the hour. The wait ends when this time runs out, or sooner when the deployment's statement timeout is the
 * shorter one: that timeout then cancels the statement that waits for the lock.
 */
export const STEWARD_LOCK_TIMEOUT_MS = 5_000;

const LOCK_NOT_AVAILABLE_IN_TIME = '55P03'; // lock_not_available: PostgreSQL's answer when lock_timeout runs out.
const STATEMENT_CANCELLED = '57014'; // query_canceled: PostgreSQL's answer when statement_timeout runs out first.

/**
 * Thrown in place of the database's error when the wait for the lock of the hour ended without the lock: `lock_timeout` ran
 * out, or a shorter statement timeout cancelled the statement. Only the lock statement's own error is replaced, so a
 * statement that failed or was cancelled after the lock was taken is never taken for this.
 */
export class StewardLockWaitEnded extends Error {
  constructor(readonly databaseError: unknown) {
    super('steward_hour_lock_wait_ended');
  }
}

const endedTheWaitForTheLock = (error: unknown): boolean =>
  error instanceof postgres.PostgresError && (error.code === LOCK_NOT_AVAILABLE_IN_TIME || error.code === STATEMENT_CANCELLED);

/**
 * The lock of one repository's hour, taken for the rest of the transaction. Every push of the repository takes it before
 * its hour is counted, so pushes made at the same moment are counted one after another: the first sees the rows of none of
 * the others, and each one after sees the rows of those before it. When the lock is not had in time, `StewardLockWaitEnded`
 * is thrown: the transaction is then to be rolled back, and nothing in it was read or written after the lock statement.
 */
export async function lockStewardHour(sql: Queryable, repositoryId: string): Promise<void> {
  try {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'steward-hour:' + repositoryId}, 0))`;
  } catch (error) {
    if (!endedTheWaitForTheLock(error)) throw error;
    throw new StewardLockWaitEnded(error);
  }
}

/**
 * Why the steward did nothing although the gates passed. Each names the one budget that was used up; when several are,
 * the one read first is named.
 */
export type StewardBudgetRefusal =
  /** The repository already got as many pushes as an hour allows. */
  | 'hourly_push_budget_exhausted'
  /** The pull request already got as many actions as a day allows. */
  | 'daily_action_budget_exhausted'
  /** The pull request is paused by its own failed actions, until a person resumes it. */
  | 'failure_breaker_tripped'
  /**
   * The repository's hour could not be read in time: another transaction of the repository held the lock longer than a push
   * waits for it, or the deployment's statement timeout, when it is the shorter one, cancelled that wait. The hour may or
   * may not be used up; the push is not made because that could not be told.
   */
  | 'hourly_push_budget_unconfirmed';

/** The reason of the ledger row that says the steward stopped because of consecutive failures. */
export const STEWARD_BREAKER_TRIPPED = 'failure_breaker_tripped';

/** Who paused a pull request that failed too often in a row: not a person, but the steward's own limit. */
export const STEWARD_BREAKER_PAUSED_BY = 'steward:failure_breaker';

export interface StewardBudget {
  /** How much of the budget was used when it was read. */
  used: number;
  /** How much the budget allows. */
  limit: number;
  /** Whether one more action would go past the limit. */
  exhausted: boolean;
}

export interface StewardBudgets {
  /** Pushes in the repository during the last hour: those that went out, and those whose fate is unknown and that keep no refusal code. */
  repository_pushes: StewardBudget;
  /** Actions on the pull request during the last day. A write the write exit answered from a write it had sent before is left out. */
  pull_request_actions: StewardBudget;
  /** Actions in a row on the pull request that failed. */
  consecutive_failures: StewardBudget;
}

/**
 * A refusal, a cancellation and an allowance are not actions: the steward did nothing. They use up no budget, and they do
 * not end a run of failures either, so a person who keeps asking about a failing pull request does not reset it by asking.
 * A write the task's own guard stopped (`stopped`) is not an action either: it counts neither as a failure nor as the action
 * that ends the run, so three stopped writes in a row pause nothing, and a failure before them is still the run it was.
 */
const isAnAction = (result: string): boolean => result === 'suggested' || result === 'pushed' || result === 'failed' || result === 'unknown';

/** An action that failed: the push failed, or a write went out whose fate could not be confirmed, with or without a refusal code. */
const isAFailure = (row: Row): boolean => row.result === 'failed' || row.result === 'unknown';

/** A push that was reserved and that nobody has yet told how it ended: it is on its way, or the process that made it stopped before it could tell. */
const isOnItsWay = (row: Row): boolean => row.result === 'unknown' && row.reason === 'push_in_flight';

/**
 * The failed actions at the end of the pull request's ledger, counted backwards. An action that went well ends the run;
 * anything that is not an action is stepped over. Right after a failure was written (`atRecord`), a push still on its way
 * is stepped over as well: it is not a failure yet, so pushes started together cannot make one real failure complete the run.
 */
function failuresInARow(rows: Row[], atRecord: boolean): number {
  let count = 0;
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    if (!row) continue;
    if (atRecord && isOnItsWay(row)) continue;
    if (isAFailure(row)) count++;
    else if (isAnAction(String(row.result))) break;
  }
  return count;
}

/**
 * The failed actions in a row at the end of the pull request's ledger, read now. The count starts after the last row that
 * says the steward stopped the pull request for that reason, so it starts over once a person has resumed it. A failure
 * written a moment ago counts at once, also inside the transaction that wrote it.
 *
 * When a request arrives, a push that is still on its way counts like any other write whose fate is unknown: a row left
 * that way by a process that stopped is never told how its push ended. Right after a failure was written (`atRecord`), to
 * decide whether that failure completes the run, such a row is left out: only pushes that ended badly complete the run.
 */
export async function stewardFailuresInARow(
  sql: Queryable,
  request: Pick<StewardRequest, 'repository_id' | 'pr_number'>,
  { atRecord = false }: { atRecord?: boolean } = {},
): Promise<number> {
  const rows = await sql`SELECT result, reason FROM steward_actions
    WHERE repository_id = ${request.repository_id} AND pr_number = ${request.pr_number}
      AND id > (SELECT coalesce(max(id), 0) FROM steward_actions
        WHERE repository_id = ${request.repository_id} AND pr_number = ${request.pr_number}
          AND result = 'denied' AND reason = ${STEWARD_BREAKER_TRIPPED})
    ORDER BY id`;
  return failuresInARow(rows, atRecord);
}

const budget = (used: number, limit: number): StewardBudget => ({ used, limit, exhausted: used >= limit });

/**
 * Reads the three budgets of one pull request from the ledger, each inside its own window:
 * - the pushes of the repository during the last hour: a `pushed` row, a `stopped` row that is a push, and an `unknown` row
 *   that is a push and keeps no refusal code, since a push that may have reached GitHub is a push all the same. The steward
 *   cannot tell whether a push the task's guard stopped left before the guard stopped it, so that row counts too;
 * - the actions of the pull request during the last day: `suggested`, `pushed`, `failed` and `stopped` rows, and an `unknown`
 *   row that keeps no refusal code, since a write that may have reached GitHub is never free. An `unknown` row with a code is
 *   a refusal that left nothing written, so it costs nothing. A row the write exit answered from a write it had sent
 *   before (`write_replayed`) costs nothing either: nothing new reached GitHub;
 * - the failed actions in a row on the pull request, counted after the last row that says the steward stopped for that
 *   reason, so the count starts over once a person has resumed the pull request. Every `unknown` row counts here, with a
 *   code or without: a write exit that keeps refusing or losing the answer should stop the steward and summon a person.
 *   A `stopped` row does not count here and does not end the run (`isAnAction`).
 */
export async function readStewardBudgets(
  sql: Queryable,
  request: Pick<StewardRequest, 'repository_id' | 'pr_number'>,
  now: Date = new Date(),
): Promise<StewardBudgets> {
  const hourAgo = new Date(now.getTime() - HOUR_MS);
  const dayAgo = new Date(now.getTime() - DAY_MS);
  const [pushes, actions, failures] = await Promise.all([
    sql`SELECT count(*)::int AS used FROM steward_actions
      WHERE repository_id = ${request.repository_id} AND created_at > ${hourAgo}
        AND (result = 'pushed' OR (result = 'stopped' AND write_kind = 'push')
          OR (result = 'unknown' AND write_kind = 'push' AND write_refusal_code IS NULL))`,
    sql`SELECT count(*)::int AS used FROM steward_actions
      WHERE repository_id = ${request.repository_id} AND pr_number = ${request.pr_number} AND created_at > ${dayAgo}
        AND NOT write_replayed
        AND (result IN ('suggested', 'pushed', 'failed', 'stopped') OR (result = 'unknown' AND write_refusal_code IS NULL))`,
    stewardFailuresInARow(sql, request),
  ]);
  return {
    repository_pushes: budget(Number(pushes[0]?.used ?? 0), STEWARD_BUDGETS.repository_pushes_per_hour),
    pull_request_actions: budget(Number(actions[0]?.used ?? 0), STEWARD_BUDGETS.pull_request_actions_per_day),
    consecutive_failures: budget(failures, STEWARD_BUDGETS.consecutive_failures),
  };
}

/**
 * Why the steward must do nothing about this pull request although the gates passed, or null when it may go on. The budgets
 * are read once, now. A pull request paused by its failures comes first, then its day, then the repository's hour; the
 * hour counts pushes alone, so it is read only for an action that would push. The ledger is read once more under the lock
 * of the repository's hour right before a push (`pushWithStewardConsent`): pushes made at the same moment on other pull
 * requests of the repository see one another there, and only there.
 */
export async function refusedByStewardBudgets(
  sql: Queryable,
  request: Pick<StewardRequest, 'repository_id' | 'pr_number'>,
  action: { pushing: boolean },
  now?: Date,
): Promise<StewardBudgetRefusal | null> {
  const budgets = await readStewardBudgets(sql, request, now);
  if (budgets.consecutive_failures.exhausted) return 'failure_breaker_tripped';
  if (budgets.pull_request_actions.exhausted) return 'daily_action_budget_exhausted';
  if (action.pushing && budgets.repository_pushes.exhausted) return 'hourly_push_budget_exhausted';
  return null;
}

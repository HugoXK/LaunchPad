import { Redactor, TaskError } from '../agent/common.js';
import { digest, fail } from '../core/security.js';
import type { Queryable } from '../db/database.js';
import { inlineCommentBody } from '../github/inline-comment.js';
import { githubWrite, type WriteContext } from '../github/write.js';
import { readPolicy } from '../projects/repo/configuration.js';
import type { Row, Store } from '../storage/database.js';
import { lockStewardHour, refusedByStewardBudgets, stewardFailuresInARow, StewardLockWaitEnded, STEWARD_BUDGETS, STEWARD_BREAKER_PAUSED_BY, STEWARD_BREAKER_TRIPPED, STEWARD_LOCK_TIMEOUT_MS } from './limits.js';
import type { StewardBudgetRefusal } from './limits.js';

/** What a person may let the steward do on their own pull requests. Each one is consented to on its own. */
export const STEWARD_CAPABILITIES = ['ci_failure_watch', 'conflict_sync', 'simple_review_fix'] as const;
export type StewardCapability = typeof STEWARD_CAPABILITIES[number];

/**
 * The one code for a decision that lacks consent. Whether the project switched the steward off or the author never
 * consented stays in the ledger (#47): a person is told no more than that the steward is not authorized.
 */
export const STEWARD_UNAUTHORIZED = 'steward_unauthorized';

/**
 * Why the steward did nothing, or why it left a suggestion instead of a push. The ledger keeps the reason that came first,
 * in the order the gates are read. A budget that is used up is a reason of its own.
 */
// `write_error`: the write exit raised instead of returning, so whether the write reached GitHub is not known.
// `push_in_flight`: a push is on its way, or its process was cut off before the push's result could be written.
export type StewardRefusal = 'paused' | 'steward_disabled' | 'no_authorization' | 'fork_pull_request' | 'write_error'
  | 'push_in_flight' | StewardBudgetRefusal;

/**
 * The refusals of the write exit that are known to have left nothing written by this attempt and that reach the steward as a raised error.
 * A rate limit is the one code the write exit raises on purpose (`githubWrite` in `src/github/write.ts`, before anything is sent or after
 * GitHub refused the request), so it is the one code kept on an unknown row. The code says that this attempt wrote nothing; it does not
 * prove that no earlier write with the same key exists, because a retry that is rate limited may follow a first attempt whose comment
 * reached GitHub. Any other raised error may have left a comment on GitHub and is kept without a code. The set is fixed: the
 * ledger function `recordStewardAction` takes no other code, and never the text of an error. The code of a refusal the write
 * exit returned as a value is kept as well, but only where the row of a push is settled with it (`StewardWriteRefused`): the
 * write exit classified that refusal itself, so its code is as good as its raised one.
 */
export const STEWARD_WRITE_REFUSAL_CODES = ['github_rate_limited'] as const;
export type StewardWriteRefusalCode = typeof STEWARD_WRITE_REFUSAL_CODES[number];

/**
 * A refusal that the write exit returned as a value instead of raising (`githubWrite` in `src/github/write.ts` answers most
 * refusals that way). A push of the steward turns every such answer into this error (`raiseStewardWriteRefusal`), so that
 * `pushWithStewardConsent` alone settles the row of the push: an answer that came back is never taken for a push that went
 * out. `code` is the write exit's own code when the write exit is certain that this attempt wrote nothing, and null when it
 * could not confirm the write, which may then have reached GitHub.
 */
export class StewardWriteRefused extends Error {
  constructor(readonly code: string | null, readonly refusal: { error: string; detail?: string }) {
    super(code === null ? 'steward_write_unconfirmed' : `steward_write_refused:${code}`);
  }
}

/**
 * The answer of the write exit to one steward write, unchanged when it is a result. An answer that carries an error is a
 * refusal, and is raised as `StewardWriteRefused`: without a code when the write exit marked it `unknown: true`, since a
 * write that may have reached GitHub has no code saying it did not, and with the write exit's code otherwise. The caller's
 * push uses this on what the write exit returns, before it returns anything itself.
 */
export function raiseStewardWriteRefusal<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  const answer = value as { error?: unknown; detail?: unknown; unknown?: unknown };
  if (typeof answer.error !== 'string' || !answer.error) return value;
  const refusal = typeof answer.detail === 'string' ? { error: answer.error, detail: answer.detail } : { error: answer.error };
  throw new StewardWriteRefused(answer.unknown === true ? null : answer.error, refusal);
}

/** The code of a raised error when it is one of the fixed refusal codes, and null for every other error. */
function writeRefusalCodeOf(error: unknown): StewardWriteRefusalCode | null {
  const code = error instanceof TaskError ? error.code : null;
  return code !== null && (STEWARD_WRITE_REFUSAL_CODES as readonly string[]).includes(code) ? code as StewardWriteRefusalCode : null;
}

/**
 * The code the row of a push keeps when the push raised: the write exit's own code when the error says that this attempt
 * wrote nothing, whether the write exit raised its refusal or returned it as a value, and null for every other error.
 */
function pushRefusalCodeOf(error: unknown): string | null {
  return error instanceof StewardWriteRefused ? error.code : writeRefusalCodeOf(error);
}

/** Whether the write exit answered a write with the result of an earlier one: `replayed` on its answer. Nothing new reached GitHub. */
function replayedWrite(value: unknown): boolean {
  return value !== null && typeof value === 'object' && (value as { replayed?: unknown }).replayed === true;
}

export interface StewardAuthorization {
  repository_id: string;
  ci_failure_watch: boolean;
  conflict_sync: boolean;
  simple_review_fix: boolean;
  /** The console account that gave or last changed the consent. */
  updated_by: string;
  updated_at: string;
}

function toAuthorization(row: Row): StewardAuthorization {
  return {
    repository_id: String(row.repository_id),
    ci_failure_watch: Boolean(row.ci_failure_watch),
    conflict_sync: Boolean(row.conflict_sync),
    simple_review_fix: Boolean(row.simple_review_fix),
    updated_by: String(row.updated_by),
    updated_at: new Date(row.updated_at as Date).toISOString(),
  };
}

/** Every consent of one person, by GitHub numeric id, in the order of the repository ids. */
export async function listStewardAuthorizations(sql: Queryable, githubUserId: string): Promise<StewardAuthorization[]> {
  const rows = await sql`SELECT repository_id, ci_failure_watch, conflict_sync, simple_review_fix, updated_by, updated_at
    FROM steward_authorizations WHERE github_user_id = ${githubUserId} ORDER BY repository_id`;
  return rows.map(toAuthorization);
}

/** Consents to exactly the capabilities named on one repository; the other capabilities are withdrawn there. */
export async function saveStewardAuthorization(
  sql: Queryable,
  consent: { github_user_id: string; repository_id: string; capabilities: readonly StewardCapability[]; updated_by: string; now?: Date },
): Promise<StewardAuthorization> {
  const has = (capability: StewardCapability): boolean => consent.capabilities.includes(capability);
  const [row] = await sql`INSERT INTO steward_authorizations
      (github_user_id, repository_id, ci_failure_watch, conflict_sync, simple_review_fix, updated_by, updated_at)
    VALUES (${consent.github_user_id}, ${consent.repository_id}, ${has('ci_failure_watch')}, ${has('conflict_sync')},
      ${has('simple_review_fix')}, ${consent.updated_by}, ${consent.now ?? new Date()})
    ON CONFLICT (github_user_id, repository_id) DO UPDATE SET
      ci_failure_watch = EXCLUDED.ci_failure_watch, conflict_sync = EXCLUDED.conflict_sync,
      simple_review_fix = EXCLUDED.simple_review_fix, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at
    RETURNING repository_id, ci_failure_watch, conflict_sync, simple_review_fix, updated_by, updated_at`;
  if (!row) return fail(500, 'steward_authorization_not_saved');
  return toAuthorization(row);
}

/** Withdraws every consent of one person on one repository. Returns whether there was one to withdraw. */
export async function revokeStewardAuthorization(sql: Queryable, githubUserId: string, repositoryId: string): Promise<boolean> {
  const rows = await sql`DELETE FROM steward_authorizations
    WHERE github_user_id = ${githubUserId} AND repository_id = ${repositoryId} RETURNING repository_id`;
  return rows.length > 0;
}

/**
 * Ends every consent given under the given GitHub users. It runs, in the caller's transaction, where the account that
 * could have withdrawn them goes away or can no longer act: a GitHub identity is unbound, or the account is deleted.
 */
export async function endStewardConsents(sql: Queryable, githubUserIds: readonly string[]): Promise<void> {
  if (githubUserIds.length) await sql`DELETE FROM steward_authorizations WHERE github_user_id = ANY(${githubUserIds as string[]})`;
}

/** Whether the person consented to this capability on the repository, read from the database now. */
export async function hasStewardConsent(
  sql: Queryable,
  request: { repository_id: string; github_user_id: string; capability: StewardCapability },
): Promise<boolean> {
  const [row] = await sql`SELECT ci_failure_watch, conflict_sync, simple_review_fix FROM steward_authorizations
    WHERE github_user_id = ${request.github_user_id} AND repository_id = ${request.repository_id}`;
  return Boolean(row?.[request.capability]);
}

/** Leaves a pull request alone from now on. Pausing it again keeps who paused it first, and when. */
export async function pauseStewardPullRequest(
  sql: Queryable,
  pullRequest: { repository_id: string; pr_number: number; paused_by: string; now?: Date },
): Promise<void> {
  await sql`INSERT INTO steward_pr_pauses (repository_id, pr_number, paused_by, paused_at)
    VALUES (${pullRequest.repository_id}, ${pullRequest.pr_number}, ${pullRequest.paused_by}, ${pullRequest.now ?? new Date()})
    ON CONFLICT (repository_id, pr_number) DO NOTHING`;
}

/** Lets the steward work on a pull request again. Only a person calls it; nothing resumes a pause by itself. */
export async function resumeStewardPullRequest(sql: Queryable, pullRequest: { repository_id: string; pr_number: number }): Promise<boolean> {
  const rows = await sql`DELETE FROM steward_pr_pauses WHERE repository_id = ${pullRequest.repository_id} AND pr_number = ${pullRequest.pr_number}
    RETURNING repository_id`;
  return rows.length > 0;
}

export async function isStewardPullRequestPaused(sql: Queryable, pullRequest: { repository_id: string; pr_number: number }): Promise<boolean> {
  const [row] = await sql`SELECT repository_id FROM steward_pr_pauses
    WHERE repository_id = ${pullRequest.repository_id} AND pr_number = ${pullRequest.pr_number}`;
  return Boolean(row);
}

/** One thing the steward was asked to do on one pull request. */
export interface StewardRequest {
  repository_id: string;
  pr_number: number;
  /** The author of the pull request, by GitHub numeric id: the person whose consent is read. */
  github_user_id: string;
  capability: StewardCapability;
  /** Whether the head of the pull request lives in a fork. A fork is never pushed to, consent or not. */
  fork: boolean;
}

/** `push`: the steward may change the branch. `suggestion`: it may only leave a comment the person applies. `none`: it does nothing. */
export type StewardMode = 'push' | 'suggestion' | 'none';

export interface StewardDecision {
  mode: StewardMode;
  /** Why the steward may not push, or null when it may. */
  refusal: StewardRefusal | null;
  /** What a person is told: the one unauthorized code for either gate, or that a fork is never pushed to. */
  code: typeof STEWARD_UNAUTHORIZED | 'fork_pull_request' | null;
}

function assertPullRequest(request: StewardRequest): void {
  if (!STEWARD_CAPABILITIES.includes(request.capability)) return fail(400, 'invalid_capability');
  if (!Number.isInteger(request.pr_number) || request.pr_number < 1) return fail(400, 'invalid_pull_request');
  if (!request.repository_id || !request.github_user_id) return fail(400, 'invalid_request');
}

/**
 * The two gates and the two refusals that need no gate, read from the database now:
 * 1. A paused pull request gets nothing from the steward.
 * 2. The project must have switched the steward on.
 * 3. The author must have consented to this capability. Both gates answer with the same code (#47).
 * 4. A pull request from a fork is never pushed to, even with every consent.
 * A refused request still gets a suggestion comment, unless it is paused: the person can apply that themselves.
 */
export async function decideStewardAction(store: Store, request: StewardRequest): Promise<StewardDecision> {
  assertPullRequest(request);
  const sql = store.pg.sql;
  if (await isStewardPullRequestPaused(sql, request)) return { mode: 'none', refusal: 'paused', code: null };
  const policy = await readPolicy(store, request.repository_id);
  if (!policy?.enabled || !Number(policy.steward_enabled)) return { mode: 'suggestion', refusal: 'steward_disabled', code: STEWARD_UNAUTHORIZED };
  if (!(await hasStewardConsent(sql, request))) return { mode: 'suggestion', refusal: 'no_authorization', code: STEWARD_UNAUTHORIZED };
  if (request.fork) return { mode: 'suggestion', refusal: 'fork_pull_request', code: 'fork_pull_request' };
  return { mode: 'push', refusal: null, code: null };
}

/**
 * What the steward did about one request. `denied`: nothing. `suggested`: no push, a suggestion comment instead.
 * `cancelled`: a queued action was dropped. `unknown`: a write may have reached GitHub and its fate is not confirmed: the
 * write exit could not confirm it or raised instead of answering, or a push was still running, or its process was cut off,
 * before its result could be written. `allowed`: the gates passed. `pushed` and `failed`: how a push ended. `stopped`:
 * the task's own guard stopped the write (`stewardGuard`), so the write is neither a failure nor a write that went out.
 */
export type StewardOutcome = 'denied' | 'suggested' | 'cancelled' | 'unknown' | 'allowed' | 'pushed' | 'failed' | 'stopped';

const comesFromARefusal = (outcome: StewardOutcome): boolean => outcome === 'denied' || outcome === 'suggested' || outcome === 'cancelled' || outcome === 'unknown';

/** What the steward wrote on a pull request: a push to its branch, or the suggestion comment left in place of a push. */
export const STEWARD_WRITE_KINDS = ['push', 'comment'] as const;
export type StewardWriteKind = (typeof STEWARD_WRITE_KINDS)[number];

/**
 * The outcomes that describe a write the steward made, or tried to make. Such a row says what the write was, so that the
 * budgets can tell a push whose fate is unknown from a comment whose fate is unknown. A refusal, a cancellation and an
 * allowance describe no write: nothing was written when they were recorded.
 */
const describesAWrite = (outcome: StewardOutcome): boolean =>
  outcome === 'suggested' || outcome === 'unknown' || outcome === 'pushed' || outcome === 'failed' || outcome === 'stopped';

/** The errors raised by the task's guard in this process, as far as a write path of the steward can tell (`stewardGuard`). */
const guardStops = new WeakSet<object>();

/**
 * The task's guard as every write path of the steward asks it. The write exit asks the guard itself as well, right before it
 * sends and again when GitHub answered with an error, and an error it raises there comes out of the write like any failure.
 * So the error is remembered here wherever the guard is asked, and a write the guard stopped is told apart from a write
 * that failed (`isStewardGuardStop`). `onStop` hears of the error too. The error itself is raised on, unchanged.
 */
export function stewardGuard(guard: (() => Promise<void>) | undefined, onStop: (error: unknown) => void): () => Promise<void> {
  return async () => {
    try { await guard?.(); }
    catch (error) {
      if (typeof error === 'object' && error !== null) guardStops.add(error);
      onStop(error);
      throw error;
    }
  };
}

/** Whether an error that came out of a write is the task's guard stopping that write, and not the write failing. */
export function isStewardGuardStop(error: unknown): boolean {
  return typeof error === 'object' && error !== null && guardStops.has(error);
}

/**
 * Writes one row to the ledger, so the reason a person was not helped is on record. A row that says nothing was done,
 * that a suggestion or a cancellation took the place of a push, or that a write was sent in place of a push and its result
 * is unknown, names the refusal it came from; every other row names none. A row that describes a write also says what
 * that write was, a push or a comment; every other row leaves that unsaid. An unknown row may also keep the code of a
 * refusal the write exit raised, when that code is one of the fixed few known to have left nothing written. A row that
 * says a write went out may also say that the write exit answered it from a write it had sent before under the same key,
 * so that nothing new reached GitHub: such a replay uses up none of the pull request's day.
 */
export async function recordStewardAction(
  sql: Queryable,
  request: StewardRequest,
  outcome: StewardOutcome,
  detail: {
    refusal?: StewardRefusal | null; head_sha?: string | null; scope_tags?: readonly string[];
    /** The write exit's own code, kept only on an unknown write that came from a raised refusal. */
    write_refusal_code?: StewardWriteRefusalCode | null;
    /** What the write was. Required on a row that describes a write, and absent from every other row. */
    write_kind?: StewardWriteKind | null;
    /**
     * Whether the write exit answered this write from a write it had sent before under the same key, so that nothing new
     * reached GitHub. Only a row that says a write went out may say so.
     */
    write_replayed?: boolean;
  } = {},
): Promise<number> {
  assertPullRequest(request);
  const refusal = detail.refusal ?? null;
  const code = detail.write_refusal_code ?? null;
  const write = detail.write_kind ?? null;
  if (comesFromARefusal(outcome) !== (refusal !== null)) return fail(400, 'invalid_steward_outcome');
  if (code !== null && (outcome !== 'unknown' || refusal !== 'write_error' || !STEWARD_WRITE_REFUSAL_CODES.includes(code))) {
    return fail(400, 'invalid_steward_outcome');
  }
  if (describesAWrite(outcome) !== (write !== null) || (write !== null && !STEWARD_WRITE_KINDS.includes(write))) {
    return fail(400, 'invalid_steward_outcome');
  }
  // A replay is the write exit's answer to a write it had sent before, so only a row that says a write went out can be one.
  const replayed = detail.write_replayed === true;
  if (replayed && outcome !== 'suggested' && outcome !== 'pushed') return fail(400, 'invalid_steward_outcome');
  const [row] = await sql`INSERT INTO steward_actions
      (repository_id, pr_number, kind, github_user_id, head_sha, scope_tags, result, reason, write_refusal_code, write_kind,
        write_replayed)
    VALUES (${request.repository_id}, ${request.pr_number}, ${request.capability}, ${request.github_user_id},
      ${detail.head_sha ?? null}, ${sql.json(detail.scope_tags ?? [])}, ${outcome}, ${refusal}, ${code}, ${write}, ${replayed})
    RETURNING id`;
  if (!row) return fail(500, 'steward_action_not_recorded');
  return Number(row.id);
}

/**
 * Records that a request got nothing because a budget is used up. For the run of failures, the pull request is paused in
 * the same transaction: from then on the steward leaves it alone, and only a person resumes it (#47). The pause is what
 * keeps the steward off the pull request; the ledger row is where the count of failures starts again once it is resumed.
 */
async function recordBudgetRefusalOn(
  sql: Queryable,
  request: StewardRequest,
  refusal: StewardBudgetRefusal,
  detail: StewardChange = {},
): Promise<void> {
  if (refusal === STEWARD_BREAKER_TRIPPED) {
    await pauseStewardPullRequest(sql, { repository_id: request.repository_id, pr_number: request.pr_number, paused_by: STEWARD_BREAKER_PAUSED_BY });
  }
  await recordStewardAction(sql, request, 'denied', { refusal, ...detail });
}

/**
 * Records a budget refusal on its own, as `assessStewardAction` does when a request arrives. The transaction takes the lock
 * of the repository's hour first, so that a run of failures ended here and the reservations of the same repository are
 * ordered: each one sees the pause the other wrote. When the wait for the lock ends without it, the refusal is recorded
 * without the lock. The pull request is paused all the same; only its order against the reservations of that moment is
 * then not guaranteed.
 */
async function recordBudgetRefusal(store: Store, request: StewardRequest, refusal: StewardBudgetRefusal, detail: StewardChange = {}): Promise<void> {
  await inStewardHourTransaction(store, request, sql => recordBudgetRefusalOn(sql, request, refusal, detail));
}

/**
 * Runs `work` in one transaction that holds the lock of the repository's hour, so that what it writes and the reservations of
 * the same repository are ordered: each one sees what the other committed. When the wait for the lock ends without it, `work`
 * runs in a transaction without the lock instead: what it writes is not lost, only its order against the reservations of that
 * moment is then not guaranteed.
 */
async function inStewardHourTransaction<T>(
  store: Store,
  request: Pick<StewardRequest, 'repository_id'>,
  work: (sql: Queryable) => Promise<T>,
): Promise<T> {
  try {
    return await store.pg.transaction(async sql => {
      await sql.unsafe(`SET LOCAL lock_timeout = ${STEWARD_LOCK_TIMEOUT_MS}`);
      await lockStewardHour(sql, request.repository_id);
      return work(sql);
    });
  } catch (error) {
    if (!(error instanceof StewardLockWaitEnded)) throw error;
  }
  return store.pg.transaction(work);
}

/**
 * Pauses the pull request by its failures when the failure written in this transaction completes the run of them (#47). The
 * pause and the ledger row that says why are written here, in the transaction of that failure, so that no later request is
 * needed to stop the steward: it leaves the pull request alone from the moment the third failure in a row is on record. The
 * row of the stop is also where the count of failures starts over, so a failure that was already on its way when the run
 * completed does not stop the pull request a second time. A push that is still on its way is not a failure yet, so it is
 * left out here: pushes started together cannot make one real failure complete the run. Returns whether the pull request is
 * paused by its failures, now.
 * Every transaction that writes a row of a failure calls this after writing it.
 */
async function tripStewardBreakerOn(sql: Queryable, request: StewardRequest, detail: StewardChange = {}): Promise<boolean> {
  if ((await stewardFailuresInARow(sql, request, { atRecord: true })) < STEWARD_BUDGETS.consecutive_failures) return false;
  await recordBudgetRefusalOn(sql, request, STEWARD_BREAKER_TRIPPED, detail);
  return true;
}

/**
 * Records a write of the steward whose fate is unknown, and pauses the pull request when that failure completes its run of
 * failures: both in one transaction, under the lock of the repository's hour when it can be had. Returns whether the pull
 * request was paused.
 */
async function recordUnknownStewardWrite(
  store: Store,
  request: StewardRequest,
  detail: { refusal: StewardRefusal | null; write_refusal_code: StewardWriteRefusalCode | null; write_kind: StewardWriteKind },
): Promise<boolean> {
  return inStewardHourTransaction(store, request, async sql => {
    await recordStewardAction(sql, request, 'unknown', detail);
    return tripStewardBreakerOn(sql, request);
  });
}

/**
 * What a new request gets. A request that may push goes on to the caller. One that gets a suggestion goes on to whoever
 * leaves the comment, which writes the ledger row once the comment is out. A paused pull request gets nothing, so its
 * row is written here: the ledger then says why the steward did nothing. The same goes for a request that used up a budget.
 * The run of failures is read as it stands when the request arrives, pushes on their way included, so it can be the request
 * that completes it (#47): the pull request is then paused as its row is written, and once that is on record the author is
 * told so, once (`tellStewardAuthorOfPause`), the way the author of a pull request paused by a recorded failure is told.
 */
export async function assessStewardAction(store: Store, request: StewardRequest, options: StewardWriteOptions = {}): Promise<StewardDecision> {
  const decision = await decideStewardAction(store, request);
  if (decision.mode === 'none') {
    await recordStewardAction(store.pg.sql, request, 'denied', { refusal: decision.refusal });
    return decision;
  }
  // The gates passed. The budgets are read before anything begins: a pull request that used up its day, or that is paused
  // by its own failures, gets nothing, and neither does a push when the repository used up its hour.
  const refusal = await refusedByStewardBudgets(store.pg.sql, request, { pushing: decision.mode === 'push' });
  if (refusal) {
    await recordBudgetRefusal(store, request, refusal);
    // The pause is on record, and nothing can undo it here: the author is told after the transaction that wrote it has
    // committed. The pause stands whatever becomes of the comment, which raises nothing (`tellStewardAuthorOfPause`).
    if (refusal === STEWARD_BREAKER_TRIPPED) await tellStewardAuthorOfPause(store, request, options);
    return { mode: 'none', refusal, code: null };
  }
  return decision;
}

export type StewardPushOutcome<T> = { pushed: false; decision: StewardDecision } | { pushed: true; value: T };

/** What the steward would change on the pull request: the commit its change is based on, and what the change touches. */
export type StewardChange = { head_sha?: string | null; scope_tags?: readonly string[] };

/** One push of the repository's hour, reserved before it is made: the row that will say how it ended, or the decision that stopped it. */
type StewardPushReservation = { id: number } | { decision: StewardDecision };

/**
 * Reserves one push of the repository's hour (#572). One transaction takes the lock of the hour, reads the budgets, reads
 * the gates again and writes the row of this push. Under the lock, pushes that start at the same moment on other pull
 * requests of the repository are counted one after another, so the push that would pass the hour's limit is refused and
 * never made. A refusal is recorded in the same transaction. Otherwise the row of the push is written with its result still
 * unknown: a push that may reach GitHub counts against every budget from the moment it is about to be made, so a push that
 * takes long, or a process that stops during one, leaves nothing to guess at. The lock is released when the transaction ends,
 * before the push runs: no lock is held across a push. When the lock cannot be had in time, nothing is read: the hour could
 * not be told, so the push is refused and the refusal is recorded on its own.
 *
 * The gates are read after the lock was taken, although they were read before the wait for it as well. Whatever was
 * committed while this push waited, a pause, a withdrawn consent, a steward switched off or the breaker tripping for the
 * same pull request, is then seen before the push is reserved, and stops it.
 */
async function reserveStewardPush(store: Store, request: StewardRequest, change: StewardChange): Promise<StewardPushReservation> {
  try {
    return await store.pg.transaction(async sql => {
      await sql.unsafe(`SET LOCAL lock_timeout = ${STEWARD_LOCK_TIMEOUT_MS}`);
      await lockStewardHour(sql, request.repository_id);
      const refusal = await refusedByStewardBudgets(sql, request, { pushing: true });
      if (refusal) {
        await recordBudgetRefusalOn(sql, request, refusal, change);
        return { decision: { mode: 'none', refusal, code: null } satisfies StewardDecision };
      }
      // `store.pg.sql` is the transaction's own connection here, so the gates are read under the lock.
      const gate = await decideStewardAction(store, request);
      if (gate.mode !== 'push') {
        await recordStewardAction(sql, request, 'denied', { refusal: gate.refusal, ...change });
        return { decision: gate };
      }
      return { id: await recordStewardAction(sql, request, 'unknown', { refusal: 'push_in_flight', write_kind: 'push', ...change }) };
    });
  } catch (error) {
    if (!(error instanceof StewardLockWaitEnded)) throw error;
    const refusal = 'hourly_push_budget_unconfirmed';
    await recordStewardAction(store.pg.sql, request, 'denied', { refusal, ...change });
    return { decision: { mode: 'none', refusal, code: null } satisfies StewardDecision };
  }
}

/**
 * How a push ended, for the row that was written before it. `pushed`: the push returned, and `replayed` says whether the
 * write exit answered it with the result of an earlier write: nothing reached GitHub again, and the day does not count it
 * (`write_replayed`; the repository's hour still does). `unknown`: the push raised; the
 * row then says that the write raised, and keeps the write exit's code when the error says that this attempt wrote nothing:
 * a refusal the write exit raised, or one it returned as a value and the push raised as `StewardWriteRefused`. The hour and
 * the day then do not count the attempt. `stopped`: the task's own guard stopped the push (`stewardGuard`). The steward
 * cannot tell whether the request left before the guard stopped it, so the hour and the day count the row all the same;
 * it is no failure, so the run of failures neither counts it nor ends with it. A row never told how its push ended stays
 * as it was written: a push that was on its way when its process was cut off, which counts against every budget.
 */
type StewardPushEnd = { result: 'pushed'; replayed: boolean } | { result: 'unknown'; write_refusal_code: string | null }
  | { result: 'stopped' };

/**
 * Writes how a push ended onto the row written before it. Only a row that still says its push is on its way is changed, so
 * a row is never told twice how its push ended. A push that went out only changes its row, and ends the pull request's run
 * of failures. A push that did not changes its row and, when that failure completes the run, pauses the pull request in the
 * same transaction (`tripStewardBreakerOn`); the function then says so. A push the task's guard stopped only changes its row:
 * the row stays where the hour and the day count it, and it is no failure.
 */
async function settleStewardPush(store: Store, request: StewardRequest, id: number, end: StewardPushEnd, change: StewardChange): Promise<boolean> {
  if (end.result === 'pushed') {
    const rows = await store.pg.sql`UPDATE steward_actions SET result = 'pushed', reason = NULL, write_replayed = ${end.replayed}
      WHERE id = ${id} AND result = 'unknown' AND reason = 'push_in_flight' AND write_kind = 'push' RETURNING id`;
    if (!rows[0]) throw new Error('steward_push_not_settled');
    return false;
  }
  if (end.result === 'stopped') {
    const rows = await store.pg.sql`UPDATE steward_actions SET result = 'stopped', reason = NULL
      WHERE id = ${id} AND result = 'unknown' AND reason = 'push_in_flight' AND write_kind = 'push' RETURNING id`;
    if (!rows[0]) throw new Error('steward_push_not_settled');
    return false;
  }
  return inStewardHourTransaction(store, request, async sql => {
    const rows = await sql`UPDATE steward_actions SET reason = 'write_error', write_refusal_code = ${end.write_refusal_code}
      WHERE id = ${id} AND result = 'unknown' AND reason = 'push_in_flight' AND write_kind = 'push' RETURNING id`;
    if (!rows[0]) throw new Error('steward_push_not_settled');
    return tripStewardBreakerOn(sql, request, change);
  });
}

/**
 * Runs a push only while the consent still holds at the moment it is about to happen, and only while the budgets allow it.
 * The gates are read before the wait for the lock of the hour, which refuses most requests at once, and again under that
 * lock, right before the row of the push is written: a consent withdrawn, a steward switched off or a pause added while
 * the push waited stops it, and the stop goes to the ledger with its reason. A push that is not allowed never calls `push`.
 *
 * The budgets are read under the lock of the repository's hour, and the row of the push is written before the push (#572),
 * so pushes that start at the same moment on different pull requests cannot both take the hour's last place. The row is
 * changed afterwards to say how the push ended. The function throws only when `push` raised: the push may then have reached
 * GitHub, and its row says so. It must be called outside any transaction, as the push itself must be, so that the lock is
 * never held across a push.
 *
 * A push is made through the write exit, which answers a refusal with a value instead of raising. The push turns such an
 * answer into an error (`raiseStewardWriteRefusal`), so that no refusal that came back is taken for a push that went out, and
 * this function stays the only writer of the row.
 */
export async function pushWithStewardConsent<T>(
  store: Store,
  request: StewardRequest,
  push: () => Promise<T>,
  change: StewardChange = {},
  options: StewardWriteOptions = {},
): Promise<StewardPushOutcome<T>> {
  const decision = await decideStewardAction(store, request);
  if (decision.mode !== 'push') {
    await recordStewardAction(store.pg.sql, request, 'denied', { refusal: decision.refusal, ...change });
    return { pushed: false, decision };
  }
  const reserved = await reserveStewardPush(store, request, change);
  if ('decision' in reserved) {
    // The reservation met the run of failures as it stood under the lock and paused the pull request, in the transaction
    // that has just ended. Its author is told so here, once, as the author of a pull request paused by a recorded failure is;
    // this push goes no further, so no other path of this function tells the author again.
    if (reserved.decision.refusal === STEWARD_BREAKER_TRIPPED) await tellStewardAuthorOfPause(store, request, options);
    return { pushed: false, decision: reserved.decision };
  }
  try {
    const value = await push();
    // The push returned. Its row says so; if the row cannot be changed, it stays unknown, which counts against every budget.
    try { await settleStewardPush(store, request, reserved.id, { result: 'pushed', replayed: replayedWrite(value) }, change); }
    catch { /* The caller is told that the push succeeded, because it did. */ }
    return { pushed: true, value };
  } catch (error) {
    // The task's own guard stopped the push (`stewardGuard`). Its row says so: the hour and the day still count it, because
    // the steward cannot tell whether the request left before the guard stopped it, and it is no failure, so it neither
    // counts towards the run of failures nor ends it. Nobody is told of a pause, and the guard's error is the one to report.
    if (isStewardGuardStop(error)) {
      try { await settleStewardPush(store, request, reserved.id, { result: 'stopped' }, change); }
      catch { /* The row then stays as written, a push on its way: it counts the attempt, which is the safe side. */ }
      throw error;
    }
    // The push raised. Whether it reached GitHub is then unknown, unless the error carries the write exit's code for a
    // refusal that wrote nothing, raised by the write exit or returned by it as a value: the row then keeps that code, so
    // that the hour and the day do not count the attempt. Any other error leaves the row unknown without a code, as a push
    // that may be out. The push's own error is the one to report.
    let paused = false;
    try { paused = await settleStewardPush(store, request, reserved.id, { result: 'unknown', write_refusal_code: pushRefusalCodeOf(error) }, change); }
    catch { /* The row then stays as written, a push on its way: it counts the attempt, which is the safe side. */ }
    // When this failure paused the pull request, its author is told so, once. The pause stands whatever becomes of the comment.
    if (paused) await tellStewardAuthorOfPause(store, request, options);
    throw error;
  }
}

/** Where on the pull request a suggestion goes: as a reply to one review comment, or on one line of the difference. */
export type StewardSuggestionPosition =
  | { in_reply_to: number }
  | { commit_id: string; path: string; line: number; side?: 'LEFT' | 'RIGHT' };

export interface StewardSuggestion {
  /** The change, as the exact content of the lines it replaces. Left out when there is nothing to offer. */
  replacement?: string;
  position: StewardSuggestionPosition;
}

/**
 * What a person reads on a pull request that got no push. It says that nothing was changed, and for a fork why. It never
 * says which gate is missing: the project's switch and the person's own consent read the same.
 */
export function stewardRefusalText(decision: StewardDecision): string {
  if (decision.code === 'fork_pull_request') return 'The steward does not push to a pull request from a fork, so nothing was changed.';
  if (decision.code === STEWARD_UNAUTHORIZED) return 'The steward is not authorized to change this pull request, so nothing was changed.';
  return fail(400, 'steward_decision_not_suggestion');
}

/**
 * What the steward does instead of a push: one review comment that says nothing was changed and, when there is a change,
 * offers it as a suggestion the person applies themselves. Nothing else is sent: no commit, no rerun, no fix.
 *
 * The comment goes through the one controlled GitHub write, like every other write. The project's capability ceiling must
 * allow comments, and the write is in the GitHub write ledger under the steward's name. The same comment posted twice
 * reaches GitHub once. The steward ledger says `suggested` once the comment is out, `denied` when it could not be posted,
 * and `unknown` when the result of the write could not be confirmed.
 */
export type StewardSuggestionResult =
  /** `sent: true`: the comment is out. `sent: false`: it is not out, and `error` says why. `unknown: true`: it may be out. */
  { sent: boolean; error?: string; unknown?: true };

export async function suggestInsteadOfPush(
  store: Store,
  request: StewardRequest,
  decision: StewardDecision,
  suggestion: StewardSuggestion,
  options: StewardWriteOptions = {},
): Promise<StewardSuggestionResult> {
  assertPullRequest(request);
  if (decision.mode !== 'suggestion') return fail(400, 'steward_decision_not_suggestion');
  // The task's own guard is asked first, before the ledger says anything about this comment, the way it is asked before
  // anything is reserved for a push: a task that was cancelled, or whose claim moved to another worker, leaves no comment
  // and no row. The write exit asks the guard again right before the comment goes out.
  await options.guard?.();
  const text = stewardRefusalText(decision);
  // The same comment in the same place has the same name, so posting it again does not post it twice.
  const name = digest(JSON.stringify([text, suggestion.replacement ?? null, suggestion.position])).slice(0, 32);
  const body = inlineCommentBody({ id: `steward-${name}`, body: text, suggested_replacement: suggestion.replacement }, 'review');
  const [repository] = await store.pg.sql`SELECT * FROM repositories WHERE id = ${request.repository_id}`;
  if (!repository) return fail(404, 'repository_not_found');
  // The gates are read once more right before the comment goes out, the same way they are read right before a push (#47):
  // a pause added since the decision stops the comment, because a paused pull request gets nothing, suggestions included.
  // The comment stays the one that was decided on. A gate that changed in the meantime does not turn this action into a
  // push; the next round decides that again.
  const fresh = await decideStewardAction(store, request);
  if (fresh.mode === 'none') {
    await recordStewardAction(store.pg.sql, request, 'denied', { refusal: fresh.refusal });
    return { sent: false, error: 'paused' };
  }
  // The ledger names the refusal that stands now. Only a refusal can stand behind a suggestion that went out: when the
  // gates now allow a push, the row keeps the refusal the comment was written for.
  const refusal = fresh.mode === 'suggestion' ? fresh.refusal : decision.refusal;
  let sent: Awaited<ReturnType<typeof githubWrite>>;
  try {
    // The steward may send this one comment and nothing else: not a review, not a merge, not a branch. The path is part of
    // what is allowed, because a review is sent the same way as a comment.
    sent = await stewardWrite(store, request, repository,
      { allowed: check => check.method === 'POST' && check.resource === 'pull_requests' && check.operation === 'reply'
          && check.path === `/pulls/${request.pr_number}/comments`,
        args: { method: 'POST', path: `/pulls/${request.pr_number}/comments`, body: { body, ...suggestion.position }, key: `suggestion:${name}` } },
      options);
  } catch (error) {
    // The task's own guard stopped the comment inside the write exit (`stewardGuard`). The row says so, as the row of a push
    // the guard stopped does: the day still counts it, because the comment may have left, and it is no failure. Nobody is
    // told of a pause, and the guard's error is the one to report.
    if (isStewardGuardStop(error)) {
      try { await recordStewardAction(store.pg.sql, request, 'stopped', { write_kind: 'comment' }); }
      catch { /* The write exit's error is the one to report. */ }
      throw error;
    }
    // The write exit can raise after the request went out, for example when it cannot record the write. Whether the comment
    // reached GitHub is then unknown, so the ledger says so before the error goes on. It keeps a fixed reason, never the
    // error's text; and if the ledger itself cannot be written, the error raised is still the write exit's.
    // The code of the error is kept only when it is one of the fixed few that the write exit raises when nothing was
    // written, so a later reader can tell this row from a comment that may be out.
    const code = writeRefusalCodeOf(error);
    // The failure is on record before the error goes on, and it pauses the pull request at once when it completes the run of
    // failures; the author is then told. If the ledger itself cannot be written, the error raised is still the write exit's.
    let paused = false;
    try { paused = await recordUnknownStewardWrite(store, request, { refusal: 'write_error', write_refusal_code: code, write_kind: 'comment' }); }
    catch { /* The write exit's error is the one to report. */ }
    if (paused) await tellStewardAuthorOfPause(store, request, options);
    throw error;
  }
  if (sent?.error) {
    // The write exit says itself whether it could not confirm the write (`unknown: true`). Such a comment may have reached
    // GitHub, so the ledger says so, not that nothing was done. Every other error is a write that was not sent.
    const unknown = sent.unknown === true;
    // A comment that may be out is a failure on record, and it pauses the pull request at once when it completes the run of
    // failures; the author is then told. Every other error is a write that was not sent, which is no failure.
    const paused = unknown && await recordUnknownStewardWrite(store, request, { refusal, write_refusal_code: null, write_kind: 'comment' });
    if (!unknown) await recordStewardAction(store.pg.sql, request, 'denied', { refusal, write_kind: null });
    if (paused) await tellStewardAuthorOfPause(store, request, options);
    const result: StewardSuggestionResult = { sent: false, error: String(sent.error) };
    if (unknown) result.unknown = true;
    return result;
  }
  // The write exit answers a comment it already sent with that earlier answer, marked `replayed`. The row is kept for
  // the record and says so, so that the repeat uses up none of the pull request's day.
  await recordStewardAction(store.pg.sql, request, 'suggested', { refusal, write_kind: 'comment', write_replayed: sent?.replayed === true });
  return { sent: true };
}

/** What a write of the steward may wait for, and where it goes when it is not GitHub: the options of a test. */
export type StewardWriteOptions = { guard?: () => Promise<void>; apiUrl?: string };

/**
 * Sends one write as the steward through the one controlled GitHub write, like every other write. The write is in the GitHub
 * write ledger under the steward's own name. `allowed` names the one route this write may take: the steward's kind gives it
 * no route, so each caller says what it may send, and nothing else goes out.
 */
async function stewardWrite(
  store: Store,
  request: StewardRequest,
  repository: Row,
  write: {
    allowed: NonNullable<WriteContext['allowed']>;
    args: { method: string; path: string; body: Record<string, unknown>; key: string };
  },
  options: StewardWriteOptions,
): Promise<any> {
  return githubWrite(
    {
      store, repository, redactor: new Redactor(), guard: options.guard ?? (async () => {}), ...(options.apiUrl ? { apiUrl: options.apiUrl } : {}),
      scope: `steward:${request.repository_id}/${request.pr_number}`, actor: { kind: 'steward' },
      tier: () => 'comment',
      allowed: write.allowed,
    },
    write.args,
  );
}

/**
 * The comment the steward leaves on a pull request it paused because its own actions kept failing (#47). Fixed, and written
 * here only: it says that the pull request is paused, and how a person resumes it. `{failures}` is replaced with the number
 * of failed actions in a row that the budget allows.
 */
export const STEWARD_BREAKER_COMMENT_TEMPLATE = 'The steward has paused this pull request after {failures} failed actions in a row. '
  + 'It will not push to this pull request or comment on it again until a person resumes it. '
  + 'The author of this pull request or a repository administrator can resume it from the steward panel of this pull request in the Launchpad console.';

/** The comment of the breaker, with the number of failures the budget allows. */
export function stewardBreakerComment(): string {
  return STEWARD_BREAKER_COMMENT_TEMPLATE.replace('{failures}', String(STEWARD_BUDGETS.consecutive_failures));
}

/** Whether the comment reached GitHub: `sent: true` says it is out, or was out already (`replayed: true`). `unknown: true`: it may be out. */
export interface StewardAuthorNotice { sent: boolean; replayed?: true; error?: string; unknown?: true }

/**
 * Tells the author of a pull request that the steward paused it by its failures, once for each pause (#47). The comment goes
 * out as the steward, through the one controlled GitHub write, and it is the one comment the steward may leave on its own.
 * Its key is the pause itself: while that pause stands, every further attempt uses the same key, and the write exit answers
 * it with the comment it already sent, so nothing more is posted. A person resuming the pull request and three new failures
 * make a new pause, and so a new comment. The pause was written before this runs and stands whatever becomes of the comment:
 * a comment that could not be posted, or whose fate is unknown, is reported to the caller and raises nothing.
 */
export async function tellStewardAuthorOfPause(store: Store, request: StewardRequest, options: StewardWriteOptions = {}): Promise<StewardAuthorNotice> {
  try {
    const [repository] = await store.pg.sql`SELECT * FROM repositories WHERE id = ${request.repository_id}`;
    const [pause] = await store.pg.sql`SELECT paused_at FROM steward_pr_pauses
      WHERE repository_id = ${request.repository_id} AND pr_number = ${request.pr_number}`;
    if (!repository || !pause) return { sent: false, error: 'steward_pull_request_not_paused' };
    let sent: Awaited<ReturnType<typeof githubWrite>>;
    try {
      sent = await stewardWrite(store, request, repository,
        { // The one route: a comment on the pull request. A review is sent the same way as a comment, so the path is part of what is allowed.
          allowed: check => check.method === 'POST' && check.operation === 'reply' && check.path === `/issues/${request.pr_number}/comments`,
          args: { method: 'POST', path: `/issues/${request.pr_number}/comments`, body: { body: stewardBreakerComment() },
            key: `breaker:${new Date(pause.paused_at as Date).getTime()}` } },
        options);
    } catch (error) {
      // The write exit raised. When the error does not say that nothing was written, the comment may be out.
      const notice: StewardAuthorNotice = { sent: false, error: error instanceof TaskError ? error.code : 'github_write_unknown' };
      if (writeRefusalCodeOf(error) === null) notice.unknown = true;
      return notice;
    }
    if (sent?.error) {
      const notice: StewardAuthorNotice = { sent: false, error: String(sent.error) };
      if (sent.unknown === true) notice.unknown = true;
      return notice;
    }
    return sent?.replayed === true ? { sent: true, replayed: true } : { sent: true };
  } catch {
    // Nothing here may stop or undo the pause, or hide the failure of the push that led here.
    return { sent: false, error: 'steward_author_notice_failed' };
  }
}

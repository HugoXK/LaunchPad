import { Redactor, TaskError } from '../agent/common.js';
import { digest, fail } from '../core/security.js';
import type { Queryable } from '../db/database.js';
import { inlineCommentBody } from '../github/inline-comment.js';
import { githubWrite } from '../github/write.js';
import { readPolicy } from '../projects/repo/configuration.js';
import type { Row, Store } from '../storage/database.js';
import { refusedByStewardBudgets, STEWARD_BREAKER_PAUSED_BY, STEWARD_BREAKER_TRIPPED } from './limits.js';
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
export type StewardRefusal = 'paused' | 'steward_disabled' | 'no_authorization' | 'fork_pull_request' | 'write_error'
  | StewardBudgetRefusal;

/**
 * The refusals of the write exit that are known to have left nothing written by this attempt and that reach the steward as a raised error.
 * A rate limit is the one code the write exit raises on purpose (`githubWrite` in `src/github/write.ts`, before anything is sent or after
 * GitHub refused the request), so it is the one code kept on an unknown row. The code says that this attempt wrote nothing; it does not
 * prove that no earlier write with the same key exists, because a retry that is rate limited may follow a first attempt whose comment
 * reached GitHub. Any other raised error may have left a comment on GitHub and is kept without a code. The set is fixed: the ledger
 * takes no other code, and never the text of an error.
 */
export const STEWARD_WRITE_REFUSAL_CODES = ['github_rate_limited'] as const;
export type StewardWriteRefusalCode = typeof STEWARD_WRITE_REFUSAL_CODES[number];

/** The code of a raised error when it is one of the fixed refusal codes, and null for every other error. */
function writeRefusalCodeOf(error: unknown): StewardWriteRefusalCode | null {
  const code = error instanceof TaskError ? error.code : null;
  return code !== null && (STEWARD_WRITE_REFUSAL_CODES as readonly string[]).includes(code) ? code as StewardWriteRefusalCode : null;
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
 * `cancelled`: a queued action was dropped. `unknown`: a write may have reached GitHub and its fate could not be
 * confirmed, because the write exit could not confirm it or raised instead of answering. `allowed`: the gates passed.
 * `pushed` and `failed`: how a push ended.
 */
export type StewardOutcome = 'denied' | 'suggested' | 'cancelled' | 'unknown' | 'allowed' | 'pushed' | 'failed';

const comesFromARefusal = (outcome: StewardOutcome): boolean => outcome === 'denied' || outcome === 'suggested' || outcome === 'cancelled' || outcome === 'unknown';

/** What the steward wrote on a pull request: a push to its branch, or the suggestion comment left in place of a push. */
export const STEWARD_WRITE_KINDS = ['push', 'comment'] as const;
export type StewardWriteKind = (typeof STEWARD_WRITE_KINDS)[number];

/**
 * The outcomes that describe a write the steward made, or tried to make. Such a row says what the write was, so that the
 * budgets can tell a push whose fate is unknown from a comment whose fate is unknown. A refusal, a cancellation and an
 * allowance describe no write: nothing was written when they were recorded.
 */
const describesAWrite = (outcome: StewardOutcome): boolean => outcome === 'suggested' || outcome === 'unknown' || outcome === 'pushed' || outcome === 'failed';

/**
 * Writes one row to the ledger, so the reason a person was not helped is on record. A row that says nothing was done,
 * that a suggestion or a cancellation took the place of a push, or that a write was sent in place of a push and its result
 * is unknown, names the refusal it came from; every other row names none. A row that describes a write also says what
 * that write was, a push or a comment; every other row leaves that unsaid. An unknown row may also keep the code of a
 * refusal the write exit raised, when that code is one of the fixed few known to have left nothing written.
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
  const [row] = await sql`INSERT INTO steward_actions
      (repository_id, pr_number, kind, github_user_id, head_sha, scope_tags, result, reason, write_refusal_code, write_kind)
    VALUES (${request.repository_id}, ${request.pr_number}, ${request.capability}, ${request.github_user_id},
      ${detail.head_sha ?? null}, ${sql.json(detail.scope_tags ?? [])}, ${outcome}, ${refusal}, ${code}, ${write})
    RETURNING id`;
  if (!row) return fail(500, 'steward_action_not_recorded');
  return Number(row.id);
}

/**
 * Records that a request got nothing because a budget is used up. For the run of failures, the pull request is paused in
 * the same transaction: from then on the steward leaves it alone, and only a person resumes it (#47). The pause is what
 * keeps the steward off the pull request; the ledger row is where the count of failures starts again once it is resumed.
 */
async function recordBudgetRefusal(
  store: Store,
  request: StewardRequest,
  refusal: StewardBudgetRefusal,
  detail: { head_sha?: string | null; scope_tags?: readonly string[] } = {},
): Promise<void> {
  await store.pg.transaction(async sql => {
    if (refusal === STEWARD_BREAKER_TRIPPED) {
      await pauseStewardPullRequest(sql, { repository_id: request.repository_id, pr_number: request.pr_number, paused_by: STEWARD_BREAKER_PAUSED_BY });
    }
    await recordStewardAction(sql, request, 'denied', { refusal, ...detail });
  });
}

/**
 * What a new request gets. A request that may push goes on to the caller. One that gets a suggestion goes on to whoever
 * leaves the comment, which writes the ledger row once the comment is out. A paused pull request gets nothing, so its
 * row is written here: the ledger then says why the steward did nothing. The same goes for a request that used up a budget.
 */
export async function assessStewardAction(store: Store, request: StewardRequest): Promise<StewardDecision> {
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
    return { mode: 'none', refusal, code: null };
  }
  return decision;
}

export type StewardPushOutcome<T> = { pushed: false; decision: StewardDecision } | { pushed: true; value: T };

/**
 * Runs a push only while the consent still holds at the moment it is about to happen. The gates are read again here,
 * right before `push` runs: a consent withdrawn, a steward switched off or a pause added since the action began stops
 * the push, and the stop goes to the ledger with its reason. A push that is not allowed never calls `push`.
 */
export async function pushWithStewardConsent<T>(
  store: Store,
  request: StewardRequest,
  push: () => Promise<T>,
  change: { head_sha?: string | null; scope_tags?: readonly string[] } = {},
): Promise<StewardPushOutcome<T>> {
  const decision = await decideStewardAction(store, request);
  if (decision.mode !== 'push') {
    await recordStewardAction(store.pg.sql, request, 'denied', { refusal: decision.refusal, ...change });
    return { pushed: false, decision };
  }
  // The budgets are read here too, right before the push: one that would be the repository's next push past its hour is
  // not made, and a pull request that used up its day or is paused by its failures is not pushed to either.
  const refusal = await refusedByStewardBudgets(store.pg.sql, request, { pushing: true });
  if (refusal) {
    await recordBudgetRefusal(store, request, refusal, change);
    return { pushed: false, decision: { mode: 'none', refusal, code: null } };
  }
  return { pushed: true, value: await push() };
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
  options: { guard?: () => Promise<void>; apiUrl?: string } = {},
): Promise<StewardSuggestionResult> {
  assertPullRequest(request);
  if (decision.mode !== 'suggestion') return fail(400, 'steward_decision_not_suggestion');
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
    sent = await githubWrite(
    {
      store, repository, redactor: new Redactor(), guard: options.guard ?? (async () => {}), ...(options.apiUrl ? { apiUrl: options.apiUrl } : {}),
      scope: `steward:${request.repository_id}/${request.pr_number}`, actor: { kind: 'steward' },
      // The steward may send this one comment and nothing else: not a review, not a merge, not a branch. The path is part of
      // what is allowed, because a review is sent the same way as a comment.
      tier: () => 'comment',
      allowed: check => check.method === 'POST' && check.resource === 'pull_requests' && check.operation === 'reply'
        && check.path === `/pulls/${request.pr_number}/comments`,
    },
      { method: 'POST', path: `/pulls/${request.pr_number}/comments`, body: { body, ...suggestion.position }, key: `suggestion:${name}` },
    );
  } catch (error) {
    // The write exit can raise after the request went out, for example when it cannot record the write. Whether the comment
    // reached GitHub is then unknown, so the ledger says so before the error goes on. It keeps a fixed reason, never the
    // error's text; and if the ledger itself cannot be written, the error raised is still the write exit's.
    // The code of the error is kept only when it is one of the fixed few that the write exit raises when nothing was
    // written, so a later reader can tell this row from a comment that may be out.
    const code = writeRefusalCodeOf(error);
    try { await recordStewardAction(store.pg.sql, request, 'unknown', { refusal: 'write_error', write_refusal_code: code, write_kind: 'comment' }); }
    catch { /* The write exit's error is the one to report. */ }
    throw error;
  }
  if (sent?.error) {
    // The write exit says itself whether it could not confirm the write (`unknown: true`). Such a comment may have reached
    // GitHub, so the ledger says so, not that nothing was done. Every other error is a write that was not sent.
    const unknown = sent.unknown === true;
    await recordStewardAction(store.pg.sql, request, unknown ? 'unknown' : 'denied', { refusal, write_kind: unknown ? 'comment' : null });
    const result: StewardSuggestionResult = { sent: false, error: String(sent.error) };
    if (unknown) result.unknown = true;
    return result;
  }
  await recordStewardAction(store.pg.sql, request, 'suggested', { refusal, write_kind: 'comment' });
  return { sent: true };
}

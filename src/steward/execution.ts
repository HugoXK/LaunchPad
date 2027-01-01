import { Redactor } from '../agent/common.js';
import { fail } from '../core/security.js';
import type { GitHub } from '../github/client.js';
import { decodedPath, githubWrite } from '../github/write.js';
import type { Row, Store } from '../storage/database.js';
import {
  assessStewardAction, pushWithStewardConsent, raiseStewardWriteRefusal, stewardGuard, suggestInsteadOfPush, STEWARD_CAPABILITIES,
  type StewardCapability, type StewardChange, type StewardDecision, type StewardPushOutcome, type StewardRequest,
  type StewardSuggestion, type StewardSuggestionResult, type StewardWriteOptions,
} from './authorizations.js';
import { readStewardTask } from './task-marker.js';

/** One write of the steward to the pull request's branch: a route of the repository's contents, with its body and the name the write exit knows it by. */
export interface StewardBranchWrite {
  method: string;
  path: string;
  body?: Record<string, unknown>;
  /** The name of this write: the write exit answers a repeated write with its earlier answer instead of sending it twice. */
  key: string;
}

/** What a steward action may do once the ledger said it may act. */
export interface StewardActionContext {
  request: StewardRequest;
  /** `push`: the action may change the branch. `suggestion`: it may only leave a comment. */
  mode: 'push' | 'suggestion';
  /**
   * The one way an action changes the pull request's branch. Each call is one push of the steward ledger, through
   * `pushWithStewardConsent`: reserved before the write, settled after it, counted against the budgets, and refused when
   * the gates no longer allow it. The write goes out as the steward, through the one controlled GitHub write, and only to
   * the pull request's head branch: a file of that branch, that branch's ref, or a Git object no branch points to yet.
   * Never another branch, never a forced update, never a merge, a review, a comment or a workflow file.
   * A refusal the write exit answers with a value is raised here as `StewardWriteRefused`, so that it is never taken for
   * a push that went out.
   */
  push(write: StewardBranchWrite, change?: StewardChange): Promise<StewardPushOutcome<unknown>>;
  /** The one comment an action leaves instead of a push, through `suggestInsteadOfPush`. */
  suggest(suggestion: StewardSuggestion): Promise<StewardSuggestionResult>;
}

/** What one capability does. The control plane registers an action for each capability; the action decides which writes to make. */
export type StewardAction = (context: StewardActionContext) => Promise<unknown>;

const actions = new Map<StewardCapability, StewardAction>();

/** Registers what one capability does. Returns what removes the action again. */
export function registerStewardAction(capability: StewardCapability, action: StewardAction): () => void {
  if (!STEWARD_CAPABILITIES.includes(capability)) return fail(400, 'invalid_capability');
  actions.set(capability, action);
  return () => { if (actions.get(capability) === action) actions.delete(capability); };
}

/**
 * Who wrote the pull request, whether its head is in another repository than its base, and the name of its head branch,
 * read from GitHub now. None of it is taken from the task's input: the consent that is read is the author's own, so the
 * author is whoever GitHub says wrote the pull request. A pull request is from a fork when its head and its base are two
 * repositories. Whether the repository is itself a fork says nothing: a pull request opened from one branch of it to
 * another is not from a fork. A pull request GitHub does not answer for, or whose author it does not name, gets nothing.
 */
export interface StewardPullRequestFacts extends Pick<StewardRequest, 'github_user_id' | 'fork'> {
  /** The head branch of the pull request, exactly as GitHub names it. Null when GitHub does not name it: no branch write is then allowed. */
  head_ref: string | null;
}

export async function stewardPullRequestFacts(github: GitHub, prNumber: number): Promise<StewardPullRequestFacts | null> {
  const pull = await github.request('GET', github.path(`/pulls/${prNumber}`), undefined, true).catch(() => null) as any;
  const author = pull?.user?.id;
  if (!pull || typeof pull !== 'object' || author === undefined || author === null || !Number.isFinite(Number(author))) return null;
  const head = repositoryIdentity(pull.head?.repo), base = repositoryIdentity(pull.base?.repo);
  // A head whose repository GitHub no longer names cannot be pushed to, and neither can one whose base is not known.
  const fork = head === null || base === null || head !== base;
  const ref = typeof pull.head?.ref === 'string' && pull.head.ref ? pull.head.ref : null;
  return { github_user_id: String(author), fork, head_ref: ref };
}

/** What identifies a repository in an answer of GitHub: its id, or else its full name. Null when the answer names neither. */
function repositoryIdentity(repo: unknown): string | null {
  if (!repo || typeof repo !== 'object') return null;
  const { id, full_name } = repo as { id?: unknown; full_name?: unknown };
  if (id !== undefined && id !== null && String(id)) return String(id);
  return typeof full_name === 'string' && full_name ? full_name.toLowerCase() : null;
}

/** The routes that create a Git object. No branch changes until a ref names the object. */
const STEWARD_OBJECT_ROUTES = ['/git/blobs', '/git/trees', '/git/commits'];

/** The answer of the steward to a write an action asked for that is not a write of the head branch. A fixed code: it carries no text of the request. */
export const STEWARD_WRITE_NOT_ALLOWED = 'steward_write_not_allowed';

/**
 * Whether the write an action asks for is a write of the pull request's head branch, and nothing else. It is decided on the
 * very request that is about to be sent (`stewardBranchWrite`), never earlier in the action. Three kinds of write are
 * allowed, and everything else is refused:
 * - a file of the head branch (`PUT` and `DELETE /contents/{path}`), whose `branch` must be the head branch's name, whole:
 *   a write that names no branch goes to the repository's default branch, and one that only begins alike is another branch;
 * - the ref of the head branch (`PATCH /git/refs/heads/{head}`), whose name in the path must be the head branch's name,
 *   whole, with the slashes a branch name may have. It is never forced: `force` must be absent, null or false;
 * - a Git object no branch points to yet (`POST /git/blobs`, `/git/trees`, `/git/commits`).
 * The path is read the way GitHub reads it, with every segment decoded (`decodedPath`), since that is the path GitHub
 * acts on: a head branch named `mai%6E` is not the path `/git/refs/heads/mai%6E`, which names `main`. A name that keeps
 * an escape once decoded is refused, which is the safe side.
 * Merging the pull request (`PUT /pulls/{n}/merge`, `POST /merges`), creating or deleting a ref, a tag, another branch,
 * a comment and a review are refused here, whatever resource the write exit files their routes under. The write exit's
 * own gates apply on top of this: the project's capability ceiling must reach the write's tier, the project must allow
 * direct branch writes, and `.github/workflows/` is never written.
 */
export function stewardWriteAllowed(write: StewardBranchWrite, headRef: string | null): boolean {
  if (!headRef) return false;
  const method = String(write.method).toUpperCase();
  // A path that does not decode is no path GitHub reads, and so no write of the head branch.
  let path: string;
  try { path = decodedPath(String(write.path)); } catch { return false; }
  const body = write.body ?? {};
  if (method === 'POST' && STEWARD_OBJECT_ROUTES.includes(path)) return true;
  // Anything but absent, null or false asks for an update that rewrites the branch's history.
  if (body.force !== undefined && body.force !== null && body.force !== false) return false;
  if (method === 'PUT' || method === 'DELETE') return path.startsWith('/contents/') && body.branch === headRef;
  const ref = method === 'PATCH' ? /^\/git\/refs\/heads\/(.+)$/.exec(path) : null;
  return ref !== null && ref[1] === headRef;
}

/**
 * One write of the steward to the pull request's head branch, through the one controlled GitHub write, like every other
 * write. It is in the GitHub write ledger under the steward's own name. The steward's kind gives it no route, so a write
 * that is not allowed (`stewardWriteAllowed`) is answered here with a refusal and a fixed code, before the write exit
 * does any work for it; nothing is sent and nothing is in the GitHub write ledger. The same decision is also the one the
 * write exit asks its caller for on the route, so that a route is sent only when both say so.
 */
async function stewardBranchWrite(store: Store, request: StewardRequest, repository: Row, write: StewardBranchWrite, options: StewardWriteOptions, headRef: string | null): Promise<unknown> {
  if (!stewardWriteAllowed(write, headRef)) return { error: STEWARD_WRITE_NOT_ALLOWED };
  return githubWrite(
    {
      store, repository, redactor: new Redactor(), guard: options.guard ?? (async () => {}), ...(options.apiUrl ? { apiUrl: options.apiUrl } : {}),
      scope: `steward:${request.repository_id}/${request.pr_number}`, actor: { kind: 'steward' },
      tier: () => 'merge',
      allowed: check => check.resource === 'contents' && stewardWriteAllowed({ method: check.method, path: check.path, body: write.body ?? {}, key: write.key }, headRef),
    },
    { method: write.method, path: write.path, body: write.body ?? {}, key: write.key },
  );
}

export type StewardTaskResult =
  /** The action ran as far as the ledger allowed. What it did is in the ledger. */
  | { outcome: 'done'; mode: 'push' | 'suggestion' }
  /** The ledger allowed nothing, and says why. */
  | { outcome: 'denied'; decision: StewardDecision }
  /** The action raised. A write it had begun is in the ledger as it ended. */
  | { outcome: 'failed'; error: string }
  /** GitHub did not answer for the pull request, so no request could be made. */
  | { outcome: 'no_pull_request' }
  /** No action is registered for the marker's capability. */
  | { outcome: 'no_action' }
  /** The input names the steward but says nothing usable. Nothing was done and nothing was written. */
  | { outcome: 'invalid' };

/** How the task of a steward run ends, from how the run ended. The task only records it: what was done is in the steward's ledger. */
export function stewardTaskSettlement(result: StewardTaskResult): { status: 'succeeded' | 'failed' | 'cancelled'; error_code: string | null } {
  switch (result.outcome) {
    case 'done': case 'denied': return { status: 'succeeded', error_code: null };
    case 'failed': return { status: 'failed', error_code: 'steward_action_failed' };
    case 'no_pull_request': return { status: 'failed', error_code: 'steward_pull_request_unavailable' };
    case 'no_action': return { status: 'failed', error_code: 'steward_action_unavailable' };
    case 'invalid': return { status: 'cancelled', error_code: 'steward_task_marker_invalid' };
  }
}

/**
 * Runs one steward task: the task entry of the steward. The ledger decides before anything begins (`assessStewardAction`).
 * A request that gets nothing ends here, with its row in the ledger. One that gets a suggestion may only leave the comment
 * of `suggestInsteadOfPush`. One that may push hands the action one way to change the branch, `push`, which goes through
 * `pushWithStewardConsent` and nothing else. The marker of the task grants none of this: it only says which capability to
 * look up, and a task whose marker is missing or unusable never comes here.
 */
export async function runStewardTask(store: Store, task: Row, repository: Row, github: GitHub, options: StewardWriteOptions = {}): Promise<StewardTaskResult> {
  const reading = readStewardTask(store, task);
  if (reading.state !== 'ready') return { outcome: 'invalid' };
  const action = actions.get(reading.marker.capability);
  if (!action) return { outcome: 'no_action' };
  const facts = await stewardPullRequestFacts(github, reading.address.pr_number);
  if (!facts) return { outcome: 'no_pull_request' };
  const request: StewardRequest = { ...reading.address, ...facts };
  /** The error of the task's guard, when the guard stopped a write of this task. */
  let stoppedBy: unknown;
  // Every write path asks the task's guard through this one, so that a stop is known as a stop wherever the guard is
  // asked: here, before anything is reserved or recorded, and inside the write exit, which asks the guard itself. The
  // comment that tells the author of a pause is such a write, whoever in this task caused the pause.
  const guard = stewardGuard(options.guard, error => { stoppedBy = error; });
  const writeOptions = { ...options, guard };
  const decision = await assessStewardAction(store, request, writeOptions);
  if (decision.mode === 'none') {
    // The request got nothing, but the task's guard may have stopped the comment that tells the author of a pause this very
    // request caused: the pause and the row of the request are on record, and the guard's error ends the task the way every
    // stop of the guard does, not as a request that was refused.
    if (stoppedBy) throw stoppedBy;
    return { outcome: 'denied', decision };
  }
  const context: StewardActionContext = {
    request,
    mode: decision.mode,
    // The write exit answers a refusal with a value. Its answer is awaited first, so that such an answer is raised here
    // and is never taken for a push that went out.
    push: async (write, change = {}) => {
      // The task's own guard is asked first, before the ledger reserves anything for this push. A task that was cancelled,
      // or whose claim moved to another worker, writes nothing more: its stop is the task's own end (`stoppedBy` below),
      // and no row of the steward says it was a push or a failure. A push the guard stops later, inside the write exit,
      // ends as `stopped` on its row: the hour and the day count it, the run of failures does not.
      await guard();
      return pushWithStewardConsent(store, request,
        async () => raiseStewardWriteRefusal(await stewardBranchWrite(store, request, repository, write, writeOptions, facts.head_ref)), change, writeOptions);
    },
    suggest: suggestion => suggestInsteadOfPush(store, request, decision, suggestion, writeOptions),
  };
  try { await action(context); }
  catch (error) { if (!stoppedBy) return { outcome: 'failed', error: String((error as Error)?.message ?? error) }; }
  // The guard stopped the task. Its error ends the task the way the engine ends any task its guard stops, whatever the
  // action made of it: a cancelled task is not a failed action of the steward.
  if (stoppedBy) throw stoppedBy;
  return { outcome: 'done', mode: decision.mode };
}

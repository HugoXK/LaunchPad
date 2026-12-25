import { HEX40 } from '../../github/git-push.js';
import { githubMaintainer } from '../../github/merge-policy.js';
import type { GitHub } from '../../github/client.js';
import type { Store } from '../../storage/database.js';
import type { ApprovalActor } from '../types.js';
import type { GateCheckRun } from './signals.js';

/**
 * Read-only GitHub access of the approval gate: the pull request, its changed files, its reviews and the check runs of
 * its head. Nothing here writes, and nothing here interprets policy.
 */

/** The pull request facts the gate needs. `head_sha` is the SHA every evaluation is bound to. */
export interface GatePullRequest {
  number: number;
  head_sha: string;
  base_ref: string;
  title: string;
  author_login: string | null;
  state: string;
  merged: boolean;
  draft: boolean;
}

export interface GateReview {
  login: string;
  user_id: string | null;
  user_type: string;
  state: string;
}

/** GitHub lists at most 300 files of a pull request; a larger change is classified on the files it does list. */
export const GATE_MAX_CHANGED_FILES = 300;
const FILE_PAGES = 3;
const CHECK_RUN_PAGES = 5;
const PAGE_SIZE = 100;

const text = (value: unknown) => (typeof value === 'string' ? value : '');
const lowerSha = (value: unknown) => (typeof value === 'string' && HEX40.test(value.toLowerCase()) ? value.toLowerCase() : null);

async function paginate<T>(github: GitHub, path: string, key: string, maxPages: number, read: (item: Record<string, unknown>) => T | null, limit = Infinity): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; page <= maxPages && out.length < limit; page++) {
    const listed = await github.request('GET', github.path(`${path}${path.includes('?') ? '&' : '?'}per_page=${PAGE_SIZE}&page=${page}`));
    const items: unknown[] = Array.isArray(listed) ? listed : listed && typeof listed === 'object' && Array.isArray((listed as Record<string, unknown>)[key])
      ? ((listed as { [key: string]: unknown[] })[key] ?? [])
      : [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const value = read(item as Record<string, unknown>);
      if (value !== null) out.push(value);
      if (out.length >= limit) break;
    }
    if (items.length < PAGE_SIZE) break;
  }
  return out;
}

export async function fetchGatePullRequest(github: GitHub, prNumber: number): Promise<GatePullRequest | null> {
  const pr = await github.request('GET', github.path(`/pulls/${prNumber}`), undefined, true);
  if (!pr || typeof pr !== 'object') return null;
  const record = pr as Record<string, any>;
  const headSha = lowerSha(record.head?.sha);
  if (!headSha) return null;
  return {
    number: Number(record.number) || prNumber,
    head_sha: headSha,
    base_ref: text(record.base?.ref),
    title: text(record.title),
    author_login: text(record.user?.login) || null,
    state: text(record.state),
    merged: record.merged === true,
    draft: record.draft === true,
  };
}

/** Repository-relative paths of the pull request's changed files. */
export const fetchGateChangedFiles = (github: GitHub, prNumber: number): Promise<string[]> =>
  paginate(github, `/pulls/${prNumber}/files`, '', FILE_PAGES, item => {
    const name = text(item.filename);
    return name ? name : null;
  }, GATE_MAX_CHANGED_FILES);

export const fetchGateReviews = (github: GitHub, prNumber: number): Promise<GateReview[]> =>
  paginate(github, `/pulls/${prNumber}/reviews`, '', 2, item => ({
    login: text((item.user as Record<string, unknown> | undefined)?.login),
    user_id: (() => {
      const id = (item.user as Record<string, unknown> | undefined)?.id;
      return id === undefined || id === null ? null : String(id);
    })(),
    user_type: text((item.user as Record<string, unknown> | undefined)?.type),
    state: text(item.state),
  }));

/** Every check run of the head, from every app and GitHub Actions. */
export const fetchGateHeadCheckRuns = (github: GitHub, headSha: string): Promise<GateCheckRun[]> =>
  paginate(github, `/commits/${headSha}/check-runs?filter=all`, 'check_runs', CHECK_RUN_PAGES, item => ({
    name: text(item.name),
    status: text(item.status),
    conclusion: typeof item.conclusion === 'string' ? item.conclusion : null,
    started_at: typeof item.started_at === 'string' ? item.started_at : null,
    created_at: typeof item.created_at === 'string' ? item.created_at : null,
    id: Number.isSafeInteger(item.id) ? Number(item.id) : undefined,
  }));

/**
 * Reviews as approval actors. Maintainers are recognized only through the platform's collaborator cache, the same rule
 * the merge queue uses; a reviewer the cache does not know does not count, which can only add a missing approval.
 */
export async function gateApprovalActors(
  store: Pick<Store, 'pg'>,
  repositoryId: string,
  reviews: readonly GateReview[],
  authorLogin: string | null,
): Promise<ApprovalActor[]> {
  const author = authorLogin ? authorLogin.toLowerCase() : null;
  const actors: ApprovalActor[] = [];
  for (const review of reviews) {
    const bot = review.user_type === 'Bot';
    const state = review.state === 'approved' || review.state === 'changes_requested' || review.state === 'dismissed' ? review.state : 'commented';
    actors.push({
      login: review.login || undefined,
      id: review.user_id ?? undefined,
      kind: bot ? 'bot' : 'human',
      is_maintainer: !bot && !!review.user_id ? await githubMaintainer(store as Store, repositoryId, review.user_id) : false,
      is_author: !!author && review.login.toLowerCase() === author,
      state,
    });
  }
  return actors;
}

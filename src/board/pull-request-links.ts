import type { Store } from '../storage/database.js';
import { extractLinkedIssueNumbers } from '../review/pr-overlap.js';
import { oldRows } from '../tasks/repo/shape.js';
import { checkSummaries, type CheckSummary } from './projection-reads.js';

// Every pull request GitHub links to an Issue by a closing keyword (#61): the projection the project Overview's Issue
// detail shows as "关联 PR". The pull_request webhook writes one PR's rows on each event; the read never asks GitHub, so
// the console answers from what the project has seen and says "unknown" where a fact is missing. A pull request counts
// as linked only when its body uses a closing keyword GitHub itself honours — nothing is inferred from a branch name, a
// title or a mention.

/** The facts of one pull request a card shows, as the webhook reported them. */
export interface PullRequestLinkFacts {
  number: number;
  title: string;
  state: 'open' | 'merged' | 'closed';
  draft: boolean;
  author: string | null;
  additions: number;
  deletions: number;
  changed_files: number;
  head_sha: string | null;
  base_ref: string | null;
  head_ref: string | null;
  mergeable: boolean | null;
  mergeable_state: string | null;
  url: string;
  created_at: string | null;
  updated_at: string | null;
}

/** A linked pull request as the Issue detail reads it, with the CI summary of its head commit. */
export interface LinkedPullRequestCard extends Omit<PullRequestLinkFacts, 'created_at' | 'updated_at'> {
  linked_by: 'closing_keyword';
  updated_at: string;
  checks: CheckSummary | null;
}

/** How many linked pull requests one Issue detail lists; older ones stay counted, not shown. */
export const linkedPullRequestLimit = 50;

const sha40 = /^[0-9a-f]{40}$/i;

function clip(value: unknown, limit: number): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}

function count(value: unknown): number {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function time(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}

function httpUrl(value: unknown): string {
  return typeof value === 'string' && /^https?:\/\/\S+$/.test(value) ? value : '';
}

/**
 * The facts a `pull_request` webhook carries about the pull request itself. A payload without a usable number has none:
 * a delivery the projection cannot key is skipped rather than written under a guess.
 */
export function pullRequestLinkFacts(payload: any): PullRequestLinkFacts | null {
  const pr = payload?.pull_request;
  if (!pr || typeof pr !== 'object') return null;
  const number = Number(pr.number);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  const merged = pr.merged === true || time(pr.merged_at) !== null;
  const closed = String(pr.state ?? '').toLowerCase() === 'closed';
  return {
    number,
    title: clip(pr.title, 300),
    state: merged ? 'merged' : closed ? 'closed' : 'open',
    draft: pr.draft === true,
    author: pr.user?.login ? clip(pr.user.login, 100) : null,
    additions: count(pr.additions),
    deletions: count(pr.deletions),
    changed_files: count(pr.changed_files),
    head_sha: typeof pr.head?.sha === 'string' && sha40.test(pr.head.sha) ? pr.head.sha : null,
    base_ref: typeof pr.base?.ref === 'string' ? clip(pr.base.ref, 200) : null,
    head_ref: typeof pr.head?.ref === 'string' ? clip(pr.head.ref, 200) : null,
    mergeable: pr.mergeable === true ? true : pr.mergeable === false ? false : null,
    mergeable_state: typeof pr.mergeable_state === 'string' ? clip(pr.mergeable_state, 40) : null,
    url: httpUrl(pr.html_url),
    created_at: time(pr.created_at),
    updated_at: time(pr.updated_at),
  };
}

/**
 * The Issues a pull request's body closes, per the same rules GitHub applies (`Closes #12`, `Fixes owner/repo#12`,
 * `Resolves https://github.com/owner/repo/issues/12`). Cross-repository references, code blocks and the PR's own number
 * are ignored; without the repository's full name only bare `#N` references count, since those are same-repository.
 */
export function pullRequestLinkedIssues(payload: any): number[] {
  const pr = payload?.pull_request;
  const body = typeof pr?.body === 'string' ? pr.body : '';
  const fullName = typeof payload?.repository?.full_name === 'string' ? payload.repository.full_name : null;
  const self = Number(pr?.number);
  return extractLinkedIssueNumbers(body, fullName, Number.isSafeInteger(self) && self > 0 ? self : null);
}

/**
 * Rewrites one pull request's links after a webhook. The set is recomputed from the event's body, so an edit that drops
 * a closing keyword removes the link, and a `closed`/`merged` event keeps the rows with the state they ended in. Runs in
 * its own transaction: a delivery whose later work fails may be retried, and the rewrite is idempotent.
 */
export async function recordPullRequestLinks(store: Store, repositoryId: string, payload: any, nowMs = Date.now()): Promise<number[]> {
  if (!repositoryId || !payload || typeof payload !== 'object') return [];
  const facts = pullRequestLinkFacts(payload);
  if (!facts) return [];
  const issues = pullRequestLinkedIssues(payload);
  const now = new Date(nowMs).toISOString();
  await store.pg.transaction(async sql => {
    for (const issue of issues) {
      await sql`INSERT INTO pull_request_links (repository_id, issue_number, pr_number, title, state, draft, author_login,
          additions, deletions, changed_files, head_sha, base_ref, head_ref, mergeable, mergeable_state, url,
          pr_created_at, pr_updated_at, first_seen_at, last_seen_at)
        VALUES (${repositoryId}, ${issue}, ${facts.number}, ${facts.title}, ${facts.state}, ${facts.draft ? 1 : 0}, ${facts.author},
          ${facts.additions}, ${facts.deletions}, ${facts.changed_files}, ${facts.head_sha}, ${facts.base_ref}, ${facts.head_ref},
          ${facts.mergeable === null ? null : facts.mergeable ? 1 : 0}, ${facts.mergeable_state}, ${facts.url},
          ${facts.created_at}, ${facts.updated_at}, ${now}, ${now})
        ON CONFLICT (repository_id, issue_number, pr_number) DO UPDATE SET
          title=excluded.title, state=excluded.state, draft=excluded.draft, author_login=excluded.author_login,
          additions=excluded.additions, deletions=excluded.deletions, changed_files=excluded.changed_files,
          head_sha=excluded.head_sha, base_ref=excluded.base_ref, head_ref=excluded.head_ref,
          mergeable=excluded.mergeable, mergeable_state=excluded.mergeable_state, url=excluded.url,
          pr_created_at=coalesce(excluded.pr_created_at, pull_request_links.pr_created_at),
          pr_updated_at=coalesce(excluded.pr_updated_at, pull_request_links.pr_updated_at),
          last_seen_at=excluded.last_seen_at`;
    }
    // A body edit that no longer closes an Issue removes the link; other rows of this PR are untouched.
    await sql`DELETE FROM pull_request_links
      WHERE repository_id=${repositoryId} AND pr_number=${facts.number} AND NOT (issue_number = ANY(${issues}::bigint[]))`;
  }, { retries: 2 });
  return issues;
}

/**
 * The pull requests linked to one Issue, open first, then merged, then closed, newest activity first. `checks` is the CI
 * summary of each PR's head commit from the project's check projection, null when no check was recorded. At most
 * `linkedPullRequestLimit` rows: the total still says how many there are.
 */
export async function issuePullRequests(store: Store, repositoryId: string, issueNumber: number): Promise<{ pull_requests: LinkedPullRequestCard[]; total: number; truncated: boolean }> {
  const sql = store.pg.sql;
  const [counted] = await sql`SELECT count(*)::integer AS n FROM pull_request_links
    WHERE repository_id=${repositoryId} AND issue_number=${issueNumber}`;
  const total = Number(counted?.n ?? 0);
  if (!total) return { pull_requests: [], total: 0, truncated: false };
  const rows = oldRows(await sql`SELECT pr_number, title, state, draft, author_login, additions, deletions, changed_files, head_sha,
      base_ref, head_ref, mergeable, mergeable_state, url, pr_updated_at, last_seen_at
    FROM pull_request_links WHERE repository_id=${repositoryId} AND issue_number=${issueNumber}
    ORDER BY CASE state WHEN 'open' THEN 0 WHEN 'merged' THEN 1 ELSE 2 END, last_seen_at DESC, pr_number DESC
    LIMIT ${linkedPullRequestLimit}`);
  const shas: { repoId: string; sha: string }[] = [];
  for (const row of rows) if (typeof row.head_sha === 'string' && sha40.test(row.head_sha)) shas.push({ repoId: repositoryId, sha: row.head_sha });
  const checks = await checkSummaries(sql, shas);
  const pull_requests: LinkedPullRequestCard[] = rows.map(row => ({
    number: Number(row.pr_number),
    title: String(row.title || ''),
    state: row.state === 'merged' ? 'merged' : row.state === 'closed' ? 'closed' : 'open',
    draft: Number(row.draft) === 1,
    author: row.author_login ? String(row.author_login) : null,
    additions: Number(row.additions ?? 0),
    deletions: Number(row.deletions ?? 0),
    changed_files: Number(row.changed_files ?? 0),
    head_sha: row.head_sha ? String(row.head_sha) : null,
    base_ref: row.base_ref ? String(row.base_ref) : null,
    head_ref: row.head_ref ? String(row.head_ref) : null,
    mergeable: row.mergeable === null || row.mergeable === undefined ? null : Number(row.mergeable) === 1,
    mergeable_state: row.mergeable_state ? String(row.mergeable_state) : null,
    url: String(row.url || ''),
    linked_by: 'closing_keyword',
    updated_at: String(row.pr_updated_at || row.last_seen_at),
    checks: row.head_sha ? (checks.get(`${repositoryId}:${row.head_sha}`) ?? null) : null,
  } as LinkedPullRequestCard));
  return { pull_requests, total, truncated: total > pull_requests.length };
}

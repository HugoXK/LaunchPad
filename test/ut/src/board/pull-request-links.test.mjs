import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {
  issuePullRequests,
  linkedPullRequestLimit,
  pullRequestLinkFacts,
  pullRequestLinkedIssues,
  recordPullRequestLinks,
} from '../../../../dist/board/pull-request-links.js';

// The Issue detail's linked pull requests (#61): a PR is linked only by a GitHub closing keyword in its body, the
// webhook rewrites one PR's links on every event, and the read answers from the projection with the CI of its head.

const payload = (overrides = {}) => ({
  repository: { full_name: 'acme/widgets' },
  pull_request: {
    number: 12,
    title: 'fix: 修复登录',
    state: 'open',
    draft: false,
    merged: false,
    merged_at: null,
    user: { login: 'alice' },
    additions: 9,
    deletions: 3,
    changed_files: 2,
    head: { sha: 'a'.repeat(40), ref: 'fix-login' },
    base: { ref: 'main' },
    mergeable: true,
    mergeable_state: 'clean',
    html_url: 'https://github.com/acme/widgets/pull/12',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-02T00:00:00Z',
    body: 'Closes #7',
    ...overrides,
  },
});

async function fixture(t) {
  const s = await openStore(':memory:', Buffer.alloc(32, 7));
  t.after(async () => { try { await s.closeAsync(); } catch {} });
  await seed(s, "INSERT OR IGNORE INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  await seed(s, "INSERT OR IGNORE INTO repositories VALUES('r','acme/widgets','o','a')");
  return { s };
}

test('pull request facts keep the state, diff size and merge state the webhook reported', () => {
  const open = pullRequestLinkFacts(payload());
  assert.deepEqual(open, {
    number: 12,
    title: 'fix: 修复登录',
    state: 'open',
    draft: false,
    author: 'alice',
    additions: 9,
    deletions: 3,
    changed_files: 2,
    head_sha: 'a'.repeat(40),
    base_ref: 'main',
    head_ref: 'fix-login',
    mergeable: true,
    mergeable_state: 'clean',
    url: 'https://github.com/acme/widgets/pull/12',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-02T00:00:00Z',
  });

  assert.equal(pullRequestLinkFacts(payload({ state: 'closed', merged: true, merged_at: '2026-12-03T00:00:00Z' })).state, 'merged');
  assert.equal(pullRequestLinkFacts(payload({ state: 'closed' })).state, 'closed');
  assert.equal(pullRequestLinkFacts(payload({ mergeable: null, mergeable_state: 'unknown' })).mergeable, null);
  assert.equal(pullRequestLinkFacts(payload({ head: { sha: 'not-a-sha', ref: 'x' } })).head_sha, null);
  assert.equal(pullRequestLinkFacts(payload({ html_url: 'javascript:alert(1)' })).url, '');
  assert.equal(pullRequestLinkFacts({ repository: { full_name: 'acme/widgets' } }), null, 'a payload without a PR is not a link fact');
  assert.equal(pullRequestLinkFacts(payload({ number: 0 })), null);
});

test('only closing keywords link an Issue, and cross-repository or quoted references do not', () => {
  const links = body => pullRequestLinkedIssues(payload({ body }));
  assert.deepEqual(links('Closes #7'), [7]);
  assert.deepEqual(links('fixes #8, resolves #9'), [8, 9]);
  assert.deepEqual(links('Fixes acme/widgets#10'), [10]);
  assert.deepEqual(links('Resolves https://github.com/acme/widgets/issues/11'), [11]);
  assert.deepEqual(links('Closes other/repo#7'), [], 'another repository\'s Issue is not this repository\'s link');
  assert.deepEqual(links('Closes https://github.com/other/repo/issues/7'), []);
  assert.deepEqual(links('Fixes codes #7'), [], 'an unrelated word that starts with fix is not a keyword');
  assert.deepEqual(links('```\nCloses #7\n```'), [], 'a code block is the text of a suggestion, not a link');
  assert.deepEqual(links('Closes #12'), [], 'a PR cannot close itself');
  assert.deepEqual(links('Closes #7 and #7'), [7]);
  assert.deepEqual(links(''), []);
});

test('a webhook writes a link per closing keyword and an edit removes the ones it dropped', async t => {
  const { s } = await fixture(t);
  assert.deepEqual(await recordPullRequestLinks(s, 'r', payload({ body: 'Closes #7\nFixes #8' }), Date.parse('2026-12-02T00:00:00Z')), [7, 8]);

  let rows = await s.pg.sql`SELECT issue_number, state, draft, author_login, additions, deletions, changed_files, mergeable, head_sha
    FROM pull_request_links WHERE repository_id='r' AND pr_number=12 ORDER BY issue_number`;
  assert.deepEqual(rows.map(r => Number(r.issue_number)), [7, 8]);
  assert.equal(rows[0].state, 'open');
  assert.equal(rows[0].author_login, 'alice');
  assert.equal(Number(rows[0].additions), 9);
  assert.equal(Number(rows[0].mergeable), 1);

  await recordPullRequestLinks(s, 'r', payload({ body: 'Fixes #8', state: 'closed', merged: true, merged_at: '2026-12-04T00:00:00Z' }), Date.parse('2026-12-04T00:00:00Z'));
  rows = await s.pg.sql`SELECT issue_number, state FROM pull_request_links WHERE repository_id='r' AND pr_number=12 ORDER BY issue_number`;
  assert.deepEqual(rows.map(r => Number(r.issue_number)), [8], 'Issue #7 is no longer closed by this PR');
  assert.equal(rows[0].state, 'merged');

  assert.deepEqual(await recordPullRequestLinks(s, 'r', { repository: { full_name: 'acme/widgets' } }), [], 'a payload without a PR writes nothing');
});

test('the Issue detail lists open, then merged, then closed links with the CI of each head commit', async t => {
  const { s } = await fixture(t);
  const at = parse => Date.parse(parse);
  await recordPullRequestLinks(s, 'r', payload({ number: 12, head: { sha: 'b'.repeat(40), ref: 'b' }, body: 'Closes #7' }), at('2026-12-02T00:00:00Z'));
  await recordPullRequestLinks(s, 'r', payload({ number: 13, state: 'closed', merged: true, merged_at: '2026-12-03T00:00:00Z', head: { sha: 'c'.repeat(40), ref: 'c' }, body: 'Closes #7' }), at('2026-12-03T00:00:00Z'));
  await recordPullRequestLinks(s, 'r', payload({ number: 14, state: 'closed', head: { sha: 'd'.repeat(40), ref: 'd' }, body: 'Closes #7' }), at('2026-12-01T00:00:00Z'));
  await recordPullRequestLinks(s, 'r', payload({ number: 15, body: 'Closes #8' }), at('2026-12-05T00:00:00Z'));
  await seed(s, `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at)
    VALUES('r',?,'check:unit','unit','completed','success',NULL,'2026-12-02T01:00:00Z')`, 'b'.repeat(40));

  const detail = await issuePullRequests(s, 'r', 7);
  assert.equal(detail.total, 3);
  assert.equal(detail.truncated, false);
  assert.deepEqual(detail.pull_requests.map(pr => [pr.number, pr.state]), [[12, 'open'], [13, 'merged'], [14, 'closed']]);
  assert.deepEqual(detail.pull_requests[0].checks, { total: 1, passed: 1, failed: 0, running: 0 });
  assert.equal(detail.pull_requests[1].checks, null, 'a head commit without recorded checks has no summary');
  assert.equal(detail.pull_requests[0].linked_by, 'closing_keyword');
  assert.deepEqual((await issuePullRequests(s, 'r', 8)).pull_requests.map(pr => pr.number), [15]);
  assert.deepEqual(await issuePullRequests(s, 'r', 999), { pull_requests: [], total: 0, truncated: false });
});

test('a busy Issue reports its total but shows at most the limit', async t => {
  const { s } = await fixture(t);
  for (let n = 1; n <= linkedPullRequestLimit + 1; n++) {
    await recordPullRequestLinks(s, 'r', payload({ number: 100 + n, body: 'Closes #7' }), Date.now() + n);
  }
  const detail = await issuePullRequests(s, 'r', 7);
  assert.equal(detail.pull_requests.length, linkedPullRequestLimit);
  assert.equal(detail.total, linkedPullRequestLimit + 1);
  assert.equal(detail.truncated, true);
});

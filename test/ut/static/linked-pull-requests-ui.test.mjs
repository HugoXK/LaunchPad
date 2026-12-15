import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

// The Issue detail's linked pull request block (#61): every PR linked by a closing keyword, with its state, diff, CI
// and merge state; when none is linked the block says so instead of guessing from a branch or a title.

const scripts = ['static/app.js', 'static/views.js', 'static/workspace.js'];
const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].join(' ');

const pr = (overrides = {}) => ({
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
  linked_by: 'closing_keyword',
  updated_at: '2026-12-02T00:00:00Z',
  checks: { total: 1, passed: 1, failed: 0, running: 0 },
  ...overrides,
});

function panel(detail) {
  const page = loadConsole(scripts, () => [200, {}]);
  return textOf(page.run(`renderIssueChainPanel(${JSON.stringify(detail)}, 'r', 7)`));
}

test('the Issue detail shows each linked PR with its author, diff, CI and merge state', () => {
  const text = panel({
    issue: { number: 7 },
    linked_pull_requests_total: 2,
    linked_pull_requests_truncated: false,
    linked_pull_requests: [
      pr(),
      pr({ number: 13, title: 'feat: 新入口', state: 'merged', author: 'bob', additions: 40, deletions: 12, changed_files: 5, checks: null }),
    ],
    tasks: [],
    dispatch_events: [],
  });

  assert.match(text, /关联 PR（2）/);
  assert.match(text, /#12 fix: 修复登录/);
  assert.match(text, /@alice/);
  assert.match(text, /\+9 −3/);
  assert.match(text, /CI 1\/1 ✓/);
  assert.match(text, /可合并/);
  assert.match(text, /开放中/);
  assert.match(text, /#13 feat: 新入口/);
  assert.match(text, /已合并/);
  assert.match(text, /CI 未知/);
});

test('a draft PR and an unknown merge state are named as such, never assumed mergeable', () => {
  const text = panel({
    issue: { number: 7 },
    linked_pull_requests_total: 1,
    linked_pull_requests: [pr({ draft: true, mergeable: null, mergeable_state: 'unknown', checks: { total: 2, passed: 1, failed: 1, running: 0 } })],
    tasks: [],
    dispatch_events: [],
  });
  assert.match(text, /草稿/);
  assert.doesNotMatch(text, /可合并/);
  assert.match(text, /合并状态未知/);
  assert.match(text, /CI 1 失败/);
});

test('without a linked PR the block states the closing keyword rule, and a truncated list reports its total', () => {
  const empty = panel({ issue: { number: 7 }, linked_pull_requests_total: 0, linked_pull_requests: [], tasks: [], dispatch_events: [] });
  assert.match(empty, /关联 PR（0）/);
  assert.match(empty, /暂无关联 PR/);
  assert.match(empty, /closing keyword/);
  assert.match(empty, /不会根据分支名或标题猜测/);

  const truncated = panel({
    issue: { number: 7 },
    linked_pull_requests_total: 51,
    linked_pull_requests_truncated: true,
    linked_pull_requests: [pr()],
    tasks: [],
    dispatch_events: [],
  });
  assert.match(truncated, /关联 PR（显示 1 \/ 共 51 个）/);
});

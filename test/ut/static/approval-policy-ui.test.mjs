import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadConsole } from '../../fixtures/console-page.mjs';

// #46: the approval policy proposals page (static/project/approval-policy.js), drawn without a browser. The service's
// answers are fixed here; what is pinned is what the page says and sends for each state, category and refusal. The
// page is loaded with the console's own request client, catalog and messages; the three widgets it draws with and the
// confirmation it asks for are stand-ins with the same signatures, because the real dialog needs a real browser.

const REPO = '101', ID = 'a'.repeat(48), ENDPOINT = `/api/repositories/${REPO}/approval-policy/proposals`;
const START = '[data-testid=approval-policy-start]';
const BASE = `#/projects/${REPO}/approval-policy`;
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
// The stand-ins of static/views/widgets.js: badge(caption, tone), button(caption, onClick, className), card(title, level)
// and askConfirm(options), which answers whether the person confirmed.
const STAND_INS = `confirmations = []; askConfirm = async options => { confirmations.push(options); return CONFIRM; };
  badge = (caption, tone) => element('span', caption, 'status' + (tone ? ' status-' + tone : ''));
  button = (caption, onClick, className = 'quiet') => { const control = element('button', caption, className); control.type = 'button'; control.addEventListener('click', onClick); return control; };
  card = (title, level = 'h3') => { const section = element('section', '', 'side-card'); section.append(element(level, title)); return section; };
  if (typeof note !== 'function') note = text => element('p', text, 'note');`;

const proposal = (patch = {}) => ({
  id: ID, repository_id: REPO, proposal_number: 7, base_revision: 3,
  candidate_risk_types: [{ id: 'secrets', name: '密钥泄露' }],
  instruction_text: '把「密钥泄露」的审批要求从 1 人调整为 2 人', diff: null, replay_report: null,
  state: 'pending', source: 'console_assistant', requested_by: 'u9', decided_by: null, applied_revision: null,
  failure_category: null, created_at: '2026-12-29T01:00:00Z', expires_at: new Date(Date.now() + 36 * 60 * 60 * 1000).toISOString(),
  decided_at: null, ...patch,
});

const REPORT = {
  complete: true, sample: { recent: 10, reverted_added: 2, total: 12 },
  before: { zeros: 3, ones: 8, twos: 1 }, after: { zeros: 5, ones: 5, twos: 2 },
  reverted: { total: 2, still_blocked: 1, unblocked_pr_numbers: [12, 40] },
  classifier_errors: { before: 1, after: 0 }, duration_ms: 1840,
};

/**
 * Opens the page on `hash` with the service answering `proposals` to the list and `detail` to the one proposal.
 * `respond` answers first when it returns a pair; the member page answers `members` or refuses.
 */
async function open({ proposals = [], detail = null, hash = detail ? `${BASE}?proposal=${ID}` : BASE, canConfigure = true, confirm = true, members = null, respond = null } = {}) {
  let settled = null;
  const page = loadConsole(['static/i18n.js', 'static/app.js', 'static/project/catalog.js', 'static/project/approval-policy.js'], (method, path, body) => {
    const override = respond?.(method, path, body);
    if (override) return override;
    if (path === `/api/repositories/${REPO}/members`) return members ? [200, members] : [403, { error: 'forbidden' }];
    if (method === 'GET' && path === ENDPOINT) return [200, { repository_id: REPO, proposals }];
    if (method === 'GET') {
      const found = settled || detail || proposals.find(item => `${ENDPOINT}/${item.id}` === path);
      return found ? [200, found] : [404, { error: 'approval_policy_proposal_not_found' }];
    }
    // Unless a test answers otherwise, the service applies or rejects as asked and answers, and later reads, the settled proposal.
    if (method === 'POST' && path === `${ENDPOINT}/${ID}/apply`) return [200, settled = proposal({ state: 'applied', decided_by: 'u9', decided_at: '2026-12-29T02:00:00Z', applied_revision: 4 })];
    if (method === 'POST' && path === `${ENDPOINT}/${ID}/reject`) return [200, settled = proposal({ state: 'rejected', decided_by: 'u9', decided_at: '2026-12-29T02:00:00Z' })];
    return [405, { error: 'method_not_allowed' }];
  });
  page.run(`me = { id: 'u9', role: 'user', csrf_token: 'c' }; current = { id: '${REPO}', section: 'approval-policy', canConfigure: ${canConfigure} };
    location.hash = ${JSON.stringify(hash)}; var confirmations, timers = []; const CONFIRM = ${confirm}; ${STAND_INS}
    // The page's own reads-again are captured instead of run, so a test states when the page would read again.
    setTimeout = (task, ms) => { timers.push({ task, ms }); return timers.length; }; clearTimeout = () => {};
    // A browser knows whether a node is still in the document; the stand-in works it out from the parents.
    Object.defineProperty(Node.prototype, 'isConnected', { configurable: true, get() { for (let node = this; node; node = node.parentElement) if (node === document.body) return true; return false; } });
    var section = approvalPolicySection(); document.body.append(section[0]);`);
  await settle();
  const root = page.run('section[0]');
  return {
    page, root,
    confirmations: () => JSON.parse(page.run('JSON.stringify(confirmations)')),
    // When the page planned to read again, in milliseconds; running the last one performs that read.
    planned: () => JSON.parse(page.run('JSON.stringify(timers.map(timer => timer.ms))')),
    readAgain: async () => { page.run('timers.splice(0).forEach(timer => timer.task())'); await settle(); },
    all: selector => root.querySelectorAll(selector),
    texts: selector => root.querySelectorAll(selector).map(node => node.textContent),
    first: selector => root.querySelector(selector),
    click: async selector => {
      const node = root.querySelector(selector);
      assert.ok(node, `${selector} is on the page`);
      for (const listener of node.listeners.click || []) await listener({ preventDefault() { node.defaultPrevented = true; } });
      await settle();
    },
  };
}

// Every text under the first element a selector finds, the element's own first; elements without text of their own are skipped.
const under = (opened, selector) => {
  const walk = node => [...(node.textContent ? [node.textContent] : []), ...node.children.flatMap(walk)];
  const node = opened.first(selector);
  return node ? walk(node) : [];
};
const json = (page, code) => JSON.parse(page.run(`JSON.stringify(${code})`));
const statusTexts = opened => opened.texts('.approval-policy-status p');

test('the six states each read as their own label in the list, and the detail offers what the state allows', async () => {
  const ended = {
    applied: { decided_by: 'u1', decided_at: '2026-12-29T02:00:00Z', applied_revision: 4 },
    rejected: { decided_by: 'u1', decided_at: '2026-12-29T02:00:00Z' },
    failed: { failure_category: 'interrupted', decided_at: '2026-12-29T02:00:00Z' },
  };
  const states = ['drafting', 'pending', 'applied', 'rejected', 'expired', 'failed'];
  const labels = ['起草与回放中', '待确认', '已应用', '已拒绝', '已过期', '失败'];
  const list = await open({ proposals: states.map(state => proposal({ state, ...ended[state] })) });
  assert.deepEqual(list.texts('[data-testid=approval-policy-row] [data-testid=approval-policy-state]'), labels);
  assert.deepEqual(list.all('[data-testid=approval-policy-row]').map(node => node.dataset.state), states);
  assert.ok(under(list, '.approval-policy-list').some(text => /最多显示最近 20 条提案/.test(text)), 'the list states its cap');
  const times = state => {
    const row = list.all('[data-testid=approval-policy-row]').find(node => node.dataset.state === state);
    return row.querySelectorAll('.approval-policy-times span').map(node => node.textContent);
  };
  assert.deepEqual(times('drafting'), ['起草与回放中，完成后可查看差异与回放结果。']);
  assert.equal(times('drafting').length, 1, 'a proposal being drafted has no creation line to repeat');
  assert.match(times('pending')[1], /^有效期至 .+（.+后到期）$/);
  assert.match(times('applied')[1], /^u1 · .+/);
  assert.match(times('rejected')[1], /^u1 · .+/);
  assert.equal(times('expired').length, 1, 'an expired proposal is not shown as decided by anyone');
  assert.match(times('failed')[1], /^结束于 .+/);

  const detail = async (state, view = 'diff') => {
    const opened = await open({ detail: proposal({ state, ...ended[state] }), hash: `${BASE}?proposal=${ID}${view === 'diff' ? '' : '&view=' + view}` });
    return { ...opened, state: () => opened.texts('[data-testid=approval-policy-head] [data-testid=approval-policy-state]'), actions: () => opened.texts('.approval-policy-actions button') };
  };
  const drafting = await detail('drafting');
  assert.deepEqual(drafting.state(), ['起草与回放中']);
  assert.deepEqual(drafting.actions(), []);
  assert.equal(drafting.first('[data-testid=approval-policy-tab-diff]'), null, 'a proposal being drafted has no difference or replay to show yet');
  assert.ok(under(drafting, '[data-testid=approval-policy-head]').includes('助手正在起草变更并回放评估影响，完成后这里会显示差异与回放结果。'));
  const pending = await detail('pending');
  assert.deepEqual(pending.actions(), ['应用提案 #7', '拒绝']);
  assert.ok(pending.first('[data-testid=approval-policy-diff]'), 'a pending proposal shows its difference');
  assert.ok(under(pending, '[data-testid=approval-policy-head]').includes('把「密钥泄露」的审批要求从 1 人调整为 2 人'), 'the detail shows the whole instruction');
  const applied = await detail('applied');
  assert.deepEqual(applied.actions(), [], 'only a pending proposal is applied or rejected');
  const facts = applied.texts('[data-testid=approval-policy-head] dd');
  assert.ok(facts.includes('4'), 'the policy version after applying is recorded');
  assert.ok(facts.some(text => /^u1 · .+/.test(text)), 'who applied it and when is recorded');
  assert.equal(applied.texts('[data-testid=approval-policy-head] dt').at(-1), '决定人');
  const rejected = await detail('rejected', 'decision');
  assert.deepEqual(rejected.actions(), []);
  assert.ok(under(rejected, '[data-testid=approval-policy-decision]').includes('拒绝为终态，如需变更请重新发起。'));
  assert.equal(rejected.all('.approval-policy-start-again').length, 1);
  const expired = await detail('expired', 'decision');
  assert.ok(under(expired, '[data-testid=approval-policy-decision]').includes('提交后未在有效期内确认，已自动过期。'));
  assert.equal(expired.all('.approval-policy-start-again').length, 1);
  const failed = await detail('failed', 'decision');
  assert.deepEqual(failed.texts('[data-testid=approval-policy-decision] [data-testid=approval-policy-failure]'), ['已中断']);
  assert.equal(failed.all('.approval-policy-start-again').length, 1);
  assert.equal(failed.first('[data-testid=approval-policy-back]').href, BASE);
});

test('the eight failure categories each have their own badge and their own explanation', async () => {
  const expected = {
    draft_timeout: ['起草超时', '模型起草未在时限内完成。'],
    draft_unavailable: ['起草服务不可用', '起草服务暂时不可用，请稍后重试。'],
    draft_invalid: ['起草结果无效', '助手未能产出合法的策略变更，请调整指令重试。'],
    replay_incomplete: ['回放未完成', '回放未在时限内完成，或用于回放的历史 PR 无法读取；未产生变更，请重新发起。'],
    replay_no_sample: ['无回放样本', '仓库尚无已合并的 PR，无法回放评估影响；这类提案按失败处理，策略没有变化。'],
    stale_base_revision: ['基准已变化', '当前策略在确认前又被修改过，请基于最新策略重新发起。'],
    apply_refused: ['应用被拒绝', '策略引擎拒绝了该变更（如违反平台红线）。'],
    interrupted: ['已中断', '控制面重启等原因中断了起草与回放。'],
  };
  for (const [category, [label, explanation]] of Object.entries(expected)) {
    const item = proposal({ state: 'failed', failure_category: category, replay_report: null });
    const list = await open({ proposals: [item] });
    assert.deepEqual(list.texts('[data-testid=approval-policy-row] [data-testid=approval-policy-failure]'), [label], category);
    const { page } = await open({ detail: item, hash: `${BASE}?proposal=${ID}&view=decision` });
    const panel = page.run("section[0].querySelector('[data-testid=approval-policy-decision]')");
    assert.equal(panel.querySelector('[data-testid=approval-policy-failure]').textContent, label, category);
    assert.ok(panel.querySelectorAll('p').some(node => node.textContent === explanation), category);
    assert.equal(panel.querySelector('[data-testid=approval-policy-apply]'), null, category);
  }
  // A category this console does not know is still shown, as the service wrote it, and never as a blank.
  const unknown = await open({ detail: proposal({ state: 'failed', failure_category: 'brand_new_reason' }), hash: `${BASE}?proposal=${ID}&view=decision` });
  assert.deepEqual(unknown.texts('[data-testid=approval-policy-decision] [data-testid=approval-policy-failure]'), ['brand_new_reason']);
  assert.ok(under(unknown, '[data-testid=approval-policy-decision]').includes('提案因未知原因失败，请重新发起；持续出现时请联系部署维护者。'));
});

test('the way to the assistant is always visible: on an empty list, when every proposal has ended, and in a failed proposal', async () => {
  const empty = await open();
  assert.equal(empty.all('[data-testid=approval-policy-empty]').length, 1);
  assert.equal(empty.all(`[data-testid=approval-policy-empty] ${START}`).length, 1, 'the empty card repeats the entry');
  const ended = await open({ proposals: [proposal({ state: 'applied', decided_by: 'u1', decided_at: '2026-12-29T02:00:00Z' }), proposal({ state: 'rejected', decided_by: 'u1', decided_at: '2026-12-29T02:00:00Z' })] });
  assert.equal(ended.all(`[data-testid=approval-policy-intro] ${START}`).length, 1, 'the standing introduction carries the entry');
  assert.equal(ended.first('[data-testid=approval-policy-intro] p').textContent, '提案由项目管理员在管理助手对话中发起：描述要调整的审批要求，助手起草变更提案并回放评估影响，完成后回到本页确认应用或拒绝。');
  assert.equal(ended.all('[data-testid=approval-policy-copy]').length, 1);
  const example = '请为本仓库起草一份审批策略变更提案：把〈风险类型〉的审批要求从〈当前值〉调整为〈目标值〉，理由：〈一句话〉；起草后请回放评估影响。';
  assert.equal(ended.first('.approval-policy-example').textContent, example);
  assert.equal(ended.first(START).href, `#/projects/${REPO}/management`);
  // The entry opens the repository's assistant with the example in its composer; nothing is sent by the page.
  ended.page.run('var opened = []; openManagementRequest = async (...args) => { opened.push(args); };');
  await ended.click(START);
  assert.equal(ended.first(START).defaultPrevented, true);
  assert.deepEqual(json(ended.page, 'opened'), [[REPO, example, { newConversation: true, title: '审批策略变更提案' }]]);
  assert.deepEqual(ended.page.requests.filter(request => request.startsWith('POST')), [], 'the page never creates, applies or rejects on its own');
});

test('the apply wording is the phrase the management assistant accepts before it applies a proposal', async () => {
  const { page } = await open();
  assert.equal(page.run('approvalPolicyApplyText(7)'), '应用提案 #7');
  const source = readFileSync(new URL('../../../src/approval/assistant/tools.ts', import.meta.url), 'utf8');
  const literal = /const APPLY_MESSAGE = \/(.+)\/([a-z]*);/.exec(source);
  assert.ok(literal, 'the assistant still states the phrase it accepts');
  const accepted = new RegExp(literal[1], literal[2]);
  assert.ok(accepted.test(page.run('approvalPolicyApplyText(7)')), 'the dialog action is accepted as it is');
  assert.ok(!accepted.test('应用提案'), 'the proposal number is part of the phrase');
});

test('the difference table shows every changed field with its value before and after, and says so when nothing differs', async () => {
  const diff = { added: ['secrets'], removed: ['typo'], unchanged: 3, changed: [{ id: 'build', fields: { required_approvals: { before: 1, after: 2 }, ai_approval_allowed: { before: true, after: false }, positive_examples: { before: [], after: ['a', 'b'] } } }] };
  const { page, first, texts } = await open({ detail: proposal({ diff }), hash: `${BASE}?proposal=${ID}` });
  assert.deepEqual(texts('[data-testid=approval-policy-diff] th'), ['风险类型', '字段', '变更前', '变更后']);
  const table = page.run("section[0].querySelector('[data-testid=approval-policy-diff] table')");
  assert.deepEqual(table.querySelector('tbody').children.map(row => row.children.map(cell => cell.textContent)), [
    ['secrets', '—', '（新增）', '密钥泄露'], ['typo', '—', 'typo', '（移除）'],
    ['build', '所需审批人数', '1', '2'], ['build', '允许 AI 审批', '是', '否'], ['build', '正向示例', '（空列表）', 'a、b'],
  ]);
  assert.deepEqual(json(page, 'approvalPolicyDiffSummary(' + JSON.stringify(diff) + ', ' + JSON.stringify(proposal().candidate_risk_types) + ')'), ['调整 build：所需审批人数、允许 AI 审批、正向示例', '新增风险类型：密钥泄露', '移除风险类型：typo']);
  assert.deepEqual(json(page, 'approvalPolicyDiffSummary(null)'), ['无字段差异']);
  const bare = await open({ detail: proposal({ diff: { added: [], removed: [], changed: [], unchanged: 5 } }), hash: `${BASE}?proposal=${ID}` });
  assert.ok(under(bare, '[data-testid=approval-policy-diff]').includes('无字段差异'));
  assert.equal(bare.first('[data-testid=approval-policy-diff] table'), null);
  assert.equal(first('[data-testid=approval-policy-tab-replay]').href, `${BASE}?proposal=${ID}&view=replay`);
  assert.equal(first('[data-testid=approval-policy-tab-diff]').getAttribute('aria-current'), 'page');
});

test('a risk type the proposal adds is shown with every field it will be created with, and the confirmation repeats how it is approved', async () => {
  const type = { id: 'secrets', name: '密钥泄露', description: '密钥进入仓库', positive_examples: ['AKIA…', 'ghp_…'], negative_examples: [], required_approvals: 2, self_approval_counts: false, ai_approval_allowed: true, required_signals: ['lint'], auto_enqueue_when_green: false, high_risk_sla_hours: 24 };
  const diff = { added: ['secrets', 'legacy'], removed: [], unchanged: 3, changed: [] };
  const shown = await open({ detail: proposal({ diff, candidate_risk_types: [type] }), hash: `${BASE}?proposal=${ID}` });
  const table = shown.page.run("section[0].querySelector('[data-testid=approval-policy-diff] table')");
  // The type comes first, then one row per field in the order the policy keeps them; a field the candidate does not carry gets no row.
  assert.deepEqual(table.querySelector('tbody').children.map(row => row.children.map(cell => cell.textContent)), [
    ['secrets', '—', '（新增）', '密钥泄露'],
    ['secrets', '说明', '—', '密钥进入仓库'], ['secrets', '正向示例', '—', 'AKIA…、ghp_…'], ['secrets', '反向示例', '—', '（空列表）'],
    ['secrets', '所需审批人数', '—', '2'], ['secrets', '自审计数', '—', '否'], ['secrets', '允许 AI 审批', '—', '是'],
    ['secrets', '必需信号', '—', 'lint'], ['secrets', '全部通过时自动入队', '—', '否'], ['secrets', '高风险处理时限（小时）', '—', '24'],
    // A type the candidate does not describe is still named, and nothing is invented for it.
    ['legacy', '—', '（新增）', 'legacy'],
  ]);
  assert.deepEqual(json(shown.page, 'approvalPolicyDiffSummary(' + JSON.stringify(diff) + ', [' + JSON.stringify(type) + '])'), [
    '新增风险类型「密钥泄露」：所需审批人数 2、自审计数 否、允许 AI 审批 是、必需信号 lint、全部通过时自动入队 否', '新增风险类型：legacy',
  ]);
  // The dialog that asks for the apply is built from the same summary, so it carries the same values.
  const dialog = await open({ detail: proposal({ diff, candidate_risk_types: [type] }) });
  dialog.page.run("section[0].querySelector('[data-testid=approval-policy-apply]').click()");
  await settle();
  assert.ok(dialog.confirmations()[0].body.includes('新增风险类型「密钥泄露」：所需审批人数 2、自审计数 否、允许 AI 审批 是、必需信号 lint、全部通过时自动入队 否'), 'the confirmation repeats the approval fields of the added type');
  assert.ok(dialog.confirmations()[0].body.includes('新增风险类型：legacy'), 'the type without approval fields is still named in its own line');
});

test('the replay report is spelled out line by line, and a proposal without one says so', async () => {
  const report = await open({ detail: proposal({ replay_report: REPORT }), hash: `${BASE}?proposal=${ID}&view=replay` });
  assert.deepEqual(report.texts('[data-testid=approval-policy-replay] li'), [
    '回放样本共 12 个已合并 PR：最近合并 10 个，被回滚过的 2 个。',
    '需要 0 人审批的 PR：当前策略 3 个，候选策略 5 个。', '需要 1 人审批的 PR：当前策略 8 个，候选策略 5 个。', '需要 2 人审批的 PR：当前策略 1 个，候选策略 2 个。',
    '被回滚过的 PR 共 2 个，候选策略下仍被拦住 1 个。', '候选策略下放行的回滚 PR：#12、#40',
    '分类失败的 PR：当前策略 1 个，候选策略 0 个。', '回放耗时 1.8 秒。',
  ]);
  const none = await open({ detail: proposal({ state: 'failed', failure_category: 'replay_incomplete' }), hash: `${BASE}?proposal=${ID}&view=replay` });
  assert.deepEqual(under(none, '[data-testid=approval-policy-replay]'), ['这条提案没有回放报告。']);
});

test('applying and rejecting ask first, send an empty body, and tell the person how the service answered', async () => {
  const detail = proposal({ diff: { added: [], removed: [], changed: [{ id: 'build', fields: { required_approvals: { before: 1, after: 2 } } }], unchanged: 2 }, replay_report: REPORT });
  const applied = await open({ detail });
  await applied.click('[data-testid=approval-policy-apply]');
  const confirmation = applied.confirmations()[0];
  assert.equal(confirmation.title, '应用提案 #7？');
  assert.equal(confirmation.action, '应用提案 #7');
  assert.deepEqual(confirmation.body, ['调整 build：所需审批人数', '回放样本共 12 个已合并 PR：最近合并 10 个，被回滚过的 2 个。', '需要 0 人审批的 PR：当前策略 3 个，候选策略 5 个。', '需要 1 人审批的 PR：当前策略 8 个，候选策略 5 个。', '需要 2 人审批的 PR：当前策略 1 个，候选策略 2 个。', '被回滚过的 PR 共 2 个，候选策略下仍被拦住 1 个。', '候选策略下放行的回滚 PR：#12、#40', '分类失败的 PR：当前策略 1 个，候选策略 0 个。', '回放耗时 1.8 秒。', '应用后，候选策略立即成为本仓库的当前策略。']);
  assert.deepEqual(applied.page.requests.filter(request => !request.endsWith('/members')), [`GET ${ENDPOINT}/${ID}`, `POST ${ENDPOINT}/${ID}/apply`, `GET ${ENDPOINT}/${ID}`], 'the apply is one empty request, followed by reading the proposal again');
  assert.deepEqual(statusTexts(applied), ['提案 #7 已应用。']);
  assert.deepEqual(applied.texts('[data-testid=approval-policy-head] [data-testid=approval-policy-state]'), ['已应用'], 'the page shows the proposal the service answered');
  assert.deepEqual(applied.texts('.approval-policy-actions button'), [], 'an applied proposal offers nothing more to confirm');

  const refused = [
    ['approval_policy_proposal_not_pending', '这条提案已不在待确认状态，可能已在别处被应用、拒绝或已过期；页面已按最新状态刷新。'],
    ['approval_policy_proposal_expired', '这条提案已超过有效期，未能应用或拒绝；请基于最新策略重新发起。'],
    ['approval_policy_proposal_stale_base_revision', '未完成：当前策略在确认前又被修改过，请基于最新策略重新发起。'],
    ['approval_policy_proposal_apply_refused', '未完成：策略引擎拒绝了该变更（如违反平台红线）。'],
  ];
  for (const [error, message] of refused) {
    const opened = await open({ detail, respond: (method, path) => method === 'POST' && path === `${ENDPOINT}/${ID}/apply` ? [409, { error }] : null });
    await opened.click('[data-testid=approval-policy-apply]');
    assert.deepEqual(statusTexts(opened), [message], error);
    assert.equal(opened.page.requests.filter(request => request === `GET ${ENDPOINT}/${ID}`).length, 2, `${error}: the page reads the proposal again`);
  }

  const declined = await open({ detail, confirm: false });
  await declined.click('[data-testid=approval-policy-apply]');
  assert.deepEqual(declined.page.requests.filter(request => request.startsWith('POST')), [], 'nothing is sent when the person does not confirm');

  const readonly = await open({ detail, canConfigure: false });
  assert.equal(readonly.first('[data-testid=approval-policy-apply]'), null, 'without config.write the apply is not offered');
  assert.equal(readonly.first('[data-testid=approval-policy-reject]'), null, 'without config.write the reject is not offered');

  const rejected = await open({ detail });
  await rejected.click('[data-testid=approval-policy-reject]');
  assert.equal(rejected.confirmations()[0].action, '拒绝');
  assert.deepEqual(rejected.page.requests.filter(request => request.startsWith('POST')), [`POST ${ENDPOINT}/${ID}/reject`]);
  assert.deepEqual(statusTexts(rejected), ['提案 #7 已拒绝。']);
  assert.deepEqual(rejected.texts('[data-testid=approval-policy-head] [data-testid=approval-policy-state]'), ['已拒绝']);
});

test('the page reads again while a proposal is drafted or waits, and stops when none does', async () => {
  const { page } = await open();
  const delay = (proposals, now = 0) => page.run(`approvalPolicyNextDelay(${JSON.stringify(proposals)}, ${now})`);
  assert.equal(await delay([{ state: 'drafting' }]), 5000);
  assert.equal(await delay([{ state: 'pending', expires_at: '1970-01-01T00:10:00Z' }]), 30000, 'a validity far away is checked at most every half minute');
  assert.equal(await delay([{ state: 'pending', expires_at: '1970-01-01T00:00:20Z' }]), 21000, 'the next read waits for the validity to pass');
  assert.equal(await delay([{ state: 'pending', expires_at: '1969-12-31T23:59:00Z' }]), 5000, 'a validity the service has not settled yet is asked again soon');
  assert.equal(await delay([{ state: 'applied' }, { state: 'expired' }]), 0);
  assert.equal(await delay('not a list'), 0);
  // The page itself plans those reads: while a proposal is drafted, and not once every proposal has ended.
  const drafting = await open({ proposals: [proposal({ state: 'drafting' })] });
  assert.deepEqual(drafting.planned(), [5000]);
  const settled = await open({ proposals: [proposal({ state: 'applied', decided_by: 'u1', decided_at: '2026-12-29T02:00:00Z' })] });
  assert.deepEqual(settled.planned(), []);
});

test('once the person has left the page, a read the page had planned is neither made nor planned again', async () => {
  // Leaving for a page that keeps this repository current replaces the section and leaves `current` as it was.
  const left = await open({ proposals: [proposal({ state: 'drafting' })] });
  assert.deepEqual(left.planned(), [5000], 'a proposal being drafted is read again soon');
  const asked = left.page.requests.length;
  left.page.run('section[0].remove()');
  await left.readAgain();
  assert.equal(left.page.requests.length, asked, 'neither the proposals nor the members are asked again');
  assert.deepEqual(left.planned(), [], 'and nothing further is planned');
  // A read that was to be tried again after a failure is dropped the same way.
  let failing = true;
  const retrying = await open({ proposals: [proposal()], respond: (method, path) => method === 'GET' && path === ENDPOINT && failing ? (failing = false, [500, { error: 'upstream_unavailable' }]) : null });
  assert.deepEqual(retrying.planned(), [5000], 'a read that may clear on its own is tried again soon');
  const beforeRetry = retrying.page.requests.length;
  retrying.page.run('section[0].remove()');
  await retrying.readAgain();
  assert.equal(retrying.page.requests.length, beforeRetry, 'the retry is not made once the page is gone');
  assert.deepEqual(retrying.planned(), []);
});

test('a confirmation outlives the reads the page makes meanwhile, and still ends in its request', async () => {
  // The person takes longer than one interval to decide, and the page keeps reading while the dialog is open.
  const decided = await open({ detail: proposal() });
  decided.page.run('var decide; askConfirm = options => { confirmations.push(options); return new Promise(resolve => { decide = resolve; }); };');
  // The control is clicked without waiting for its action, because the action is what waits for the person here.
  decided.page.run("section[0].querySelector('[data-testid=approval-policy-apply]').click()");
  await settle();
  assert.equal(decided.confirmations().length, 1, 'the page asked before anything was sent');
  assert.deepEqual(decided.planned(), [30000], 'the page plans to read the proposal again while the person decides');
  await decided.readAgain();
  decided.page.run('decide(true)');
  await settle();
  assert.deepEqual(decided.page.requests.filter(request => !request.endsWith('/members')), [`GET ${ENDPOINT}/${ID}`, `GET ${ENDPOINT}/${ID}`, `POST ${ENDPOINT}/${ID}/apply`, `GET ${ENDPOINT}/${ID}`], 'the read made during the confirmation is followed by the apply and one read after it');
  assert.deepEqual(statusTexts(decided), ['提案 #7 已应用。']);
  // Leaving the page while the dialog is open still cancels the request: there is no page left to tell.
  const gone = await open({ detail: proposal() });
  gone.page.run('var decide; askConfirm = () => new Promise(resolve => { decide = resolve; });');
  gone.page.run("section[0].querySelector('[data-testid=approval-policy-apply]').click()");
  await settle();
  gone.page.run('section[0].remove(); decide(true)');
  await settle();
  assert.deepEqual(gone.page.requests.filter(request => request.startsWith('POST')), [], 'nothing is applied for a page the person has left');
  // Rejecting waits for the person the same way, and the reads made meanwhile do not take the request away either.
  const refusing = await open({ detail: proposal() });
  refusing.page.run('var decide; askConfirm = options => { confirmations.push(options); return new Promise(resolve => { decide = resolve; }); };');
  refusing.page.run("section[0].querySelector('[data-testid=approval-policy-reject]').click()");
  await settle();
  assert.equal(refusing.confirmations()[0].action, '拒绝', 'the page asked before anything was sent');
  await refusing.readAgain();
  refusing.page.run('decide(true)');
  await settle();
  assert.deepEqual(refusing.page.requests.filter(request => !request.endsWith('/members')), [`GET ${ENDPOINT}/${ID}`, `GET ${ENDPOINT}/${ID}`, `POST ${ENDPOINT}/${ID}/reject`, `GET ${ENDPOINT}/${ID}`], 'the read made during the confirmation is followed by the reject and one read after it');
  assert.deepEqual(statusTexts(refusing), ['提案 #7 已拒绝。']);
});

test('a read that may clear on its own is tried again, and the page settles once it does', async () => {
  let failing = true;
  const opened = await open({ proposals: [proposal()], respond: (method, path) => method === 'GET' && path === ENDPOINT && failing ? (failing = false, [500, { error: 'upstream_unavailable' }]) : null });
  assert.deepEqual(statusTexts(opened), ['读取暂时失败，正在自动重试…']);
  assert.deepEqual(opened.planned(), [5000]);
  await opened.readAgain();
  assert.deepEqual(statusTexts(opened), []);
  assert.equal(opened.all('[data-testid=approval-policy-row]').length, 1);
  assert.deepEqual(opened.planned(), [30000], 'a pending proposal is read again at most every half minute');
});

test('a read the page cannot recover from shows the reason and a way to retry, and sends nothing else', async () => {
  const opened = await open({ respond: (method, path) => method === 'GET' && path === ENDPOINT ? [403, { error: 'forbidden' }] : null });
  assert.equal(statusTexts(opened).length, 1);
  assert.match(statusTexts(opened)[0], /^读取提案失败：.*(403|forbidden)/);
  assert.deepEqual(opened.texts('.approval-policy-status button'), ['重试读取']);
  assert.equal(opened.first('[data-testid=approval-policy-list]'), null);
  assert.deepEqual(opened.page.requests.filter(request => request.startsWith('POST')), []);
});

test('account ids read as names when the member page provides them, and stay as ids when it does not', async () => {
  const rejected = { state: 'rejected', decided_by: 'u1', decided_at: '2026-12-29T02:00:00Z' };
  const named = await open({ detail: proposal(rejected), hash: `${BASE}?proposal=${ID}`, members: { read_at: '2026-12-29T01:00:00Z', grants: [{ principal_id: 'u9', principal_name: '林一' }, { principal_id: 'u1', principal_name: '周二' }] } });
  const facts = named.texts('[data-testid=approval-policy-head] dd');
  assert.ok(facts.some(text => /（发起人 林一）$/.test(text)), 'the proposer reads by name');
  assert.ok(facts.some(text => /^周二 · /.test(text)), 'who rejected it reads by name');
  assert.deepEqual(named.page.requests.filter(request => request.endsWith('/members')), [`GET /api/repositories/${REPO}/members`], 'the names are read once');
  const bare = await open({ detail: proposal(rejected), hash: `${BASE}?proposal=${ID}` });
  assert.ok(bare.texts('[data-testid=approval-policy-head] dd').some(text => /^u1 · /.test(text)));
  assert.ok(bare.texts('[data-testid=approval-policy-head] dd').some(text => /（发起人 u9）$/.test(text)));
});

test('every message of the page exists in both dictionaries', async () => {
  const { page } = await open();
  const keys = json(page, "Object.keys(i18nMessages['zh-CN']).filter(key => key.startsWith('approvalPolicy.'))");
  assert.ok(keys.length >= 80, 'the page has its own messages');
  assert.deepEqual(keys.sort(), json(page, "Object.keys(i18nMessages.en).filter(key => key.startsWith('approvalPolicy.'))").sort());
});

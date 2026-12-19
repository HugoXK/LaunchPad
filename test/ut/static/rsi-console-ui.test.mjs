// Console sandbox tests for the RSI console loop (#48 S4, static/project/rsi-console.js and the
// eval-admin sub-tab wiring): approved sub-tab names/order, the replay tab hidden until the
// super-admin eval.pr_replay flag is on, reuse of the existing replay / pairing / promotion
// endpoints, the rollback confirmation dialog with target and from→to pointers and mandatory
// reason, the per-project opt-in card, and the read-only non-sensitive history card.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = ['static/app.js', 'static/views.js', 'static/project.js', 'static/manager.js', 'static/roles.js'];
const settle = () => new Promise(resolve => setTimeout(resolve, 25));
const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].join(' ');
const walk = (node, visit) => { visit(node); for (const child of node.children || []) walk(child, visit); };
const findByTestId = (node, testid) => {
  let hit = null;
  walk(node, current => { if (!hit && current.dataset?.testid === testid) hit = current; });
  return hit;
};
const buttons = node => {
  const found = [];
  walk(node, current => { if (current.tagName === 'BUTTON') found.push(current); });
  return found;
};
const buttonByLabel = (node, label) => buttons(node).find(button => button.textContent.trim() === label) || null;
const fieldByName = (node, name) => {
  let hit = null;
  walk(node, current => { if (!hit && current.name === name) hit = current; });
  return hit;
};
const tabIds = node => findByTestId(node, 'admin-eval-subtabs').querySelectorAll('[data-testid]').map(tab => tab.getAttribute('data-testid'));
const tabLabels = node => findByTestId(node, 'admin-eval-subtabs').querySelectorAll('[data-testid]').map(tab => tab.textContent.trim());

const skillId = 'console:101:deploy-ops';
const encodedSkill = encodeURIComponent(skillId);
const sampleSkills = [{ id: skillId, slug: 'deploy-ops', name: '部署运维', origin: 'console', latest_version: 2 }];
const sampleCandidates = [
  { id: 'cand-eval', repository_id: '101', skill_id: skillId, base_version: 1, name: '升级提案', status: 'evaluating', file_count: 1, total_bytes: 120, created_at: '2026-12-10T00:00:00Z' },
  { id: 'cand-promoted', repository_id: '101', skill_id: skillId, base_version: 1, name: '已晋升提案', status: 'promoted', file_count: 1, total_bytes: 120, created_at: '2026-12-10T00:00:00Z' },
];
const sampleEval = { id: 'eval-1', candidate_id: 'cand-eval', repository_id: '101', skill_id: skillId, set_id: 'set-1', model_id: 'model-1', model_name: 'fixture-model', split: null, status: 'completed', baseline_valid: 0.4, candidate_valid: 0.8, tasks_total: 3, created_at: '2026-12-10T00:00:00Z' };
const sampleReport = {
  eval: sampleEval,
  results: [
    { task_id: 'task-1', split: 'validation', baseline: { status: 'scored', score: 0.2, observed: { secret: 'OBSERVED-SENTINEL' } }, candidate: { status: 'scored', score: 0.9, observed: { secret: 'OBSERVED-SENTINEL' } } },
  ],
  usage: {}, usage_rows: [],
};
const sampleEvents = {
  candidate_id: 'cand-promoted',
  events: [
    { id: 'e1', event: 'promoted', actor: 'admin-1', created_at: '2026-12-10T01:00:00Z', detail: { version: 2, previous_version: 1, eval_id: 'eval-1', gate: { verdict: 'promote' } } },
  ],
};
const sampleHistory = {
  repository_id: '101',
  opt_in: { enabled: true, updated_by: 'admin-1', updated_at: '2026-12-10T00:00:00Z' },
  history: [
    { id: 'evt-1', event: 'rolled_back', skill_id: skillId, candidate_id: 'cand-promoted', from_version: 2, to_version: 1, reason: '回归问题', eval_id: 'eval-1', decision: { verdict: 'promote' }, actor: 'admin-1', created_at: '2026-12-10T02:00:00Z', rolled_back_at: '2026-12-10T02:00:00Z' },
    { id: 'evt-0', event: 'promoted', skill_id: skillId, candidate_id: 'cand-promoted', previous_version: 1, version: 2, reason: null, eval_id: 'eval-1', decision: { verdict: 'promote' }, actor: 'admin-1', created_at: '2026-12-10T01:00:00Z', rolled_back_at: null },
  ],
  audit: [
    { id: 'a1', seq: 2, user_id: 'admin-1', action: 'skill_candidate.rolled_back', resource_id: 'cand-promoted', created_at: '2026-12-10T02:00:00Z' },
    { id: 'a2', seq: 1, user_id: 'admin-1', action: 'skill_candidate.promoted', resource_id: 'cand-promoted', created_at: '2026-12-10T01:00:00Z' },
  ],
};

function rsiConsolePage({ replayOn = false, role = 'super_admin', onApi = null } = {}) {
  const calls = [];
  const page = loadConsole(scripts, (method, path, body) => {
    calls.push({ method, path, body });
    const custom = onApi?.(method, path, body);
    if (custom) return custom;
    if (method === 'GET' && path.startsWith('/api/eval/sets?')) return [200, { sets: [{ id: 'set-1', name: '冒烟题集', description: '', task_counts: { train: 0, validation: 1, test: 0 }, created_at: '2026-12-10T00:00:00Z' }], total: 1, next_offset: null }];
    if (method === 'GET' && path === '/api/repositories/101/skills?limit=100&origin=console') return [200, { skills: sampleSkills, total: 1, next_offset: null }];
    if (method === 'GET' && path.includes('/candidates?')) {
      const promotedOnly = path.includes('status=promoted');
      return [200, { skill_id: skillId, candidates: promotedOnly ? sampleCandidates.filter(c => c.status === 'promoted') : sampleCandidates, total: 2, next_offset: null }];
    }
    if (method === 'GET' && path === `/api/repositories/101/skills/${encodedSkill}/candidates/cand-eval/evaluations?limit=50`) return [200, { candidate_id: 'cand-eval', evals: [sampleEval], total: 1, next_offset: null }];
    if (method === 'GET' && path === `/api/repositories/101/skills/${encodedSkill}/candidates/cand-eval/evaluations/eval-1/report`) return [200, sampleReport];
    if (method === 'GET' && path === `/api/repositories/101/skills/${encodedSkill}/candidates/cand-promoted/events`) return [200, sampleEvents];
    if (method === 'GET' && path === '/api/repositories/101/rsi-console') return [200, sampleHistory];
    if (method === 'POST' && path === '/api/repositories/101/rsi-console/opt-in') return [200, { repository_id: '101', opt_in: { enabled: body.enabled, updated_by: 'u-1', updated_at: '2026-12-10T03:00:00Z' } }];
    if (method === 'GET' && path === '/api/eval/replay-runs?repository_id=101&limit=50') return [200, { runs: [{ id: 'run-1', repository_id: '101', set_id: 'set-1', model_id: 'model-1', model_name: 'fixture-model', target: 'ai_review', target_version: 'ai_review.v1', split: null, status: 'pending', tasks_total: 2, tasks_succeeded: 0, tasks_failed: 0, tasks_skipped: 0, created_at: '2026-12-10T00:00:00Z' }], total: 1, next_offset: null }];
    return [200, {}];
  });
  page.run(`
    globalThis.structuredClone = v => JSON.parse(JSON.stringify(v));
    me = { id: 'u-1', role: ${JSON.stringify(role)}, csrf_token: 'csrf', eval_task_bank_ui: true, eval_pr_replay: ${replayOn}, eval_skill_candidates_ui: true, eval_skill_variants_pairing: true, eval_skill_promotion: true };
    current = { id: '101', section: 'roles', repository: { id: '101', full_name: 'acme/alpha', owner_id: 'owner-1' }, policy: { enabled: 1 }, account: null, installed: null, environment: null, rules: null };
    renderToken = 1;
    location.hash = '#/projects/101/roles?tab=eval';
  `);
  return { page, calls };
}

const drawEvalTab = async page => {
  page.run("(() => { const out = adminEvalBankTab('101'); $('project-page').replaceChildren(...out); return out; })()");
  await settle();
  return page.run("$('project-page')");
};

test('eval console exposes the approved RSI sub-tabs; replay stays hidden until eval.pr_replay is on', async () => {
  const off = rsiConsolePage({ replayOn: false });
  const rootOff = await drawEvalTab(off.page);
  assert.deepEqual(tabIds(rootOff), ['admin-eval-subtab-bank', 'admin-eval-subtab-pairwise', 'admin-eval-subtab-gate', 'admin-eval-subtab-rollback']);
  assert.deepEqual(tabLabels(rootOff), ['题库', '配对对比', '晋升门禁', '回滚']);
  assert.equal(findByTestId(rootOff, 'admin-eval-subtab-replay'), null);

  const on = rsiConsolePage({ replayOn: true });
  const rootOn = await drawEvalTab(on.page);
  assert.deepEqual(tabIds(rootOn), ['admin-eval-subtab-bank', 'admin-eval-subtab-replay', 'admin-eval-subtab-pairwise', 'admin-eval-subtab-gate', 'admin-eval-subtab-rollback']);
  assert.deepEqual(tabLabels(rootOn), ['题库', '回放运行', '配对对比', '晋升门禁', '回滚']);
  // The pre-existing task-bank content is still rendered by default.
  assert.ok(findByTestId(rootOn, 'admin-eval-sets'));
  assert.ok(findByTestId(rootOn, 'admin-eval-bank-work'));
});

test('replay sub-tab lists runs, creates one through /api/eval/replay-runs and renders report summaries only', async () => {
  const { page, calls } = rsiConsolePage({
    replayOn: true,
    onApi: (method, path, body) => {
      if (method === 'POST' && path === '/api/eval/replay-runs') return [200, { id: 'run-2', status: 'pending' }];
      if (method === 'GET' && path === '/api/eval/replay-runs/run-1/report') {
        return [200, {
          run: { id: 'run-1', target: 'ai_review', target_version: 'ai_review.v1', status: 'completed', tasks_succeeded: 2, tasks_failed: 0, tasks_skipped: 0, tasks_total: 2, error: null },
          results: [{ task_id: 'task-1', split: 'test', kind: 'pull_request', status: 'scored', verdict: 'pass', score: 1, error: null, observed: { secret: 'OBSERVED-SENTINEL' } }],
          metrics: {}, usage: {},
        }];
      }
      return null;
    },
  });
  let root = await drawEvalTab(page);
  buttonByLabel(findByTestId(root, 'admin-eval-subtabs'), '回放运行').click();
  await settle();
  root = page.run("$('project-page')");
  const list = findByTestId(root, 'rsi-replay-list');
  assert.match(textOf(list), /run-1/);
  assert.match(textOf(list), /等待中/);
  const setSelect = findByTestId(root, 'rsi-replay-set');
  assert.equal(setSelect.options.length, 1);
  assert.equal(setSelect.value, 'set-1');
  findByTestId(root, 'rsi-replay-target').value = 'security_scan_deterministic';
  buttonByLabel(findByTestId(root, 'rsi-replay-runs'), '创建回放运行').click();
  await settle();
  const created = calls.find(call => call.method === 'POST' && call.path === '/api/eval/replay-runs');
  assert.deepEqual(created.body, { set_id: 'set-1', target: 'security_scan_deterministic' });
  buttonByLabel(findByTestId(root, 'rsi-replay-list'), '查看报告').click();
  await settle();
  const report = textOf(findByTestId(root, 'rsi-replay-report'));
  assert.match(report, /task-1/);
  assert.match(report, /pass/);
  assert.doesNotMatch(report, /OBSERVED-SENTINEL/);
});

test('pairwise sub-tab starts an evaluation via the existing pairing API and renders non-raw report summaries', async () => {
  const { page, calls } = rsiConsolePage({
    onApi: (method, path, body) => {
      if (method === 'POST' && path === `/api/repositories/101/skills/${encodedSkill}/candidates/cand-eval/evaluate`) return [200, { id: 'eval-2', status: 'completed' }];
      return null;
    },
  });
  let root = await drawEvalTab(page);
  buttonByLabel(findByTestId(root, 'admin-eval-subtabs'), '配对对比').click();
  await settle();
  root = page.run("$('project-page')");
  assert.ok(findByTestId(root, 'rsi-pairwise'));
  const skillSelect = findByTestId(root, 'rsi-pairwise-skill');
  assert.equal(skillSelect.value, skillId);
  const candidateSelect = findByTestId(root, 'rsi-pairwise-candidate');
  assert.equal(candidateSelect.value, 'cand-eval');
  assert.match(textOf(findByTestId(root, 'rsi-pairwise-evals')), /eval-1/);
  buttonByLabel(findByTestId(root, 'rsi-pairwise-card'), '发起配对评估').click();
  await settle();
  const posted = calls.find(call => call.method === 'POST' && call.path.endsWith('/candidates/cand-eval/evaluate'));
  assert.deepEqual(posted.body, { set_id: 'set-1' });
  assert.ok(calls.some(call => call.method === 'GET' && call.path.endsWith('/evaluations?limit=50')));
  buttonByLabel(findByTestId(root, 'rsi-pairwise-evals'), '查看报告').click();
  await settle();
  const report = textOf(findByTestId(root, 'rsi-pairwise-report'));
  assert.match(report, /task-1/);
  assert.match(report, /scored · 0.2/);
  assert.doesNotMatch(report, /OBSERVED-SENTINEL/);
});

test('gate sub-tab previews read-only, validates rejection reason and posts promote/reject', async () => {
  const { page, calls } = rsiConsolePage({
    onApi: (method, path, body) => {
      if (method === 'GET' && path.includes('/promotion-gate?')) {
        return [200, {
          candidate_id: 'cand-eval', skill_id: skillId, candidate_status: 'evaluating', eval_id: 'eval-1',
          evidence: { pairing_status: 'completed', baseline: { scored: 1, failed: 0, skipped: 0, valid: 0.4, cost: 0.1 }, candidate: { scored: 1, failed: 0, skipped: 0, valid: 0.8, cost: 0.12 } },
          gate: { verdict: 'promote', baseline_valid: 0.4, candidate_valid: 0.8, valid_delta: 0.4, baseline_cost: 0.1, candidate_cost: 0.12, cost_ratio: 1.2 },
        }];
      }
      if (method === 'POST' && path.endsWith('/promote')) return [200, { promotion: { version: 2, previous_version: 1 } }];
      if (method === 'POST' && path.endsWith('/reject')) return [200, { status: 'rejected' }];
      return null;
    },
  });
  let root = await drawEvalTab(page);
  buttonByLabel(findByTestId(root, 'admin-eval-subtabs'), '晋升门禁').click();
  await settle();
  root = page.run("$('project-page')");
  assert.equal(findByTestId(root, 'rsi-gate-eval').value, 'eval-1');
  buttonByLabel(findByTestId(root, 'rsi-gate-card'), '检查晋升门禁').click();
  await settle();
  const preview = textOf(findByTestId(root, 'rsi-gate-preview-box'));
  assert.match(preview, /门禁预览（只读）/);
  assert.match(preview, /通过（promote）/);
  assert.match(preview, /valid 0\.8/);
  assert.ok(calls.some(call => call.method === 'GET' && call.path.includes('/promotion-gate?eval_id=eval-1')));

  // Empty rejection reason never reaches the API.
  const rejectBefore = calls.filter(call => call.method === 'POST' && call.path.endsWith('/reject')).length;
  buttonByLabel(findByTestId(root, 'rsi-gate-card'), '拒绝候选').click();
  await settle();
  assert.equal(calls.filter(call => call.method === 'POST' && call.path.endsWith('/reject')).length, rejectBefore);
  assert.match(textOf(findByTestId(root, 'rsi-gate-card')), /请填写拒绝原因/);

  fieldByName(findByTestId(root, 'rsi-gate-card'), 'rsi-gate-reject-reason').value = '证据不足';
  buttonByLabel(findByTestId(root, 'rsi-gate-card'), '拒绝候选').click();
  await settle();
  const rejected = calls.find(call => call.method === 'POST' && call.path.endsWith('/reject'));
  assert.deepEqual(rejected.body, { reason: '证据不足' });

  buttonByLabel(findByTestId(root, 'rsi-gate-card'), '晋升候选').click();
  await settle();
  const promoted = calls.find(call => call.method === 'POST' && call.path.endsWith('/promote'));
  assert.deepEqual(promoted.body, { eval_id: 'eval-1' });
});

test('rollback sub-tab toggles project opt-in, requires a reason and confirms target plus from→to pointers', async () => {
  const { page, calls } = rsiConsolePage({
    onApi: (method, path, body) => {
      if (method === 'POST' && path.endsWith('/cand-promoted/rollback')) {
        return [200, { rollback: { version: 1, previous_version: 2, from_version: 2, to_version: 1, reason: body.reason } }];
      }
      return null;
    },
  });
  let root = await drawEvalTab(page);
  buttonByLabel(findByTestId(root, 'admin-eval-subtabs'), '回滚').click();
  await settle();
  root = page.run("$('project-page')");
  assert.ok(findByTestId(root, 'rsi-rollback'));
  // Opt-in status and non-sensitive history + audit rows render.
  const optIn = findByTestId(root, 'rsi-console-optin');
  assert.match(textOf(optIn), /已开启/);
  const history = findByTestId(root, 'rsi-console-history');
  const historyText = textOf(history);
  for (const fragment of ['晋升', '回滚', `v2 → v1`, '回归问题', 'eval-1', '通过（promote）', '回滚已晋升技能']) assert.ok(historyText.includes(fragment), fragment);
  assert.doesNotMatch(historyText, /OBSERVED-SENTINEL/);
  // Toggling opt-in posts and refreshes the history card.
  const historyBefore = calls.filter(call => call.method === 'GET' && call.path === '/api/repositories/101/rsi-console').length;
  buttonByLabel(optIn, '关闭本项目试点').click();
  await settle();
  const toggle = calls.find(call => call.method === 'POST' && call.path === '/api/repositories/101/rsi-console/opt-in');
  assert.deepEqual(toggle.body, { enabled: false });
  assert.ok(calls.filter(call => call.method === 'GET' && call.path === '/api/repositories/101/rsi-console').length > historyBefore);

  // Missing reason is refused before opening the confirmation dialog.
  buttonByLabel(findByTestId(root, 'rsi-rollback-card'), '回滚…').click();
  await settle();
  assert.equal(findByTestId(root, 'rsi-rollback-dialog'), null);
  assert.match(textOf(findByTestId(root, 'rsi-rollback-card')), /请填写回滚理由/);

  fieldByName(findByTestId(root, 'rsi-rollback-card'), 'rsi-rollback-reason').value = '线上回归，回滚恢复';
  buttonByLabel(findByTestId(root, 'rsi-rollback-card'), '回滚…').click();
  await settle();
  const dialog = findByTestId(root, 'rsi-rollback-dialog');
  assert.ok(dialog, 'confirmation dialog opens');
  const dialogText = textOf(dialog);
  assert.match(dialogText, /部署运维/);
  assert.match(dialogText, /v2 → v1/);
  assert.match(dialogText, /线上回归，回滚恢复/);
  assert.match(dialogText, /eval-1/);
  const rollbackBefore = calls.filter(call => call.method === 'POST' && call.path.endsWith('/rollback')).length;
  buttonByLabel(dialog, '确认回滚').click();
  await settle();
  assert.equal(rollbackBefore, 0, 'no rollback before confirmation');
  const rolled = calls.find(call => call.method === 'POST' && call.path.endsWith('/rollback'));
  assert.deepEqual(rolled.body, { reason: '线上回归，回滚恢复' });
  assert.match(textOf(findByTestId(page.run("$('project-page')"), 'rsi-rollback-card')), /已回滚：v2 → v1/);
});

test('history card is reused by the activity page and hides itself on 403 for ordinary members', async () => {
  const forbidden = rsiConsolePage({
    role: 'project_admin',
    onApi: (method, path) => {
      if (method === 'GET' && path === '/api/repositories/101/rsi-console') return [403, { error: 'capability_forbidden' }];
      return null;
    },
  });
  forbidden.page.run("(() => { const node = rsiConsoleHistoryCard('101', { hideWhenForbidden: true }); $('activity-page').replaceChildren(node); return node; })()");
  await settle();
  assert.equal(forbidden.page.run("$('activity-page').firstElementChild.hidden"), true);

  const allowed = rsiConsolePage({ role: 'project_admin' });
  allowed.page.run("(() => { const node = rsiConsoleHistoryCard('101', { hideWhenForbidden: true }); $('activity-page').replaceChildren(node); return node; })()");
  await settle();
  const card = allowed.page.run("$('activity-page').firstElementChild");
  assert.equal(card.hidden, false);
  const text = textOf(card);
  for (const fragment of ['RSI 晋升与回滚历史', 'v2 → v1', '回归问题', '相关审计记录', '回滚已晋升技能']) assert.ok(text.includes(fragment), fragment);
});

test('RSI console frontend has no raw HTML injection or inline event handlers', () => {
  const source = readFileSync('static/project/rsi-console.js', 'utf8');
  assert.doesNotMatch(source, /\binnerHTML\b|\bouterHTML\b|insertAdjacentHTML|onclick\s*=|onchange\s*=|oninput\s*=/);
});

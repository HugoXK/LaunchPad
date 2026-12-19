import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const settle = () => new Promise(resolve => setTimeout(resolve, 25));
const text = node => [node?.textContent || '', ...(node?.children || []).map(text)].filter(Boolean).join('\n');

const plan = {
  understanding: '给任务详情页接入方案确认操作',
  files: ['static/views/task-plan-first.js', '.github/workflows/release.yml'],
  estimated_changed_lines: 320,
  verification: ['npm run check', 'npm run test:e2e'],
  assumptions: ['后端接口已上线'],
  uncertainties: ['控制台窄屏布局'],
};
const assessment = { high_risk: true, changed_files: 2, estimated_changed_lines: 320, reasons: ['changed_lines:320>=300', 'protected_path:workflow'] };
const progressWith = (status, over = {}) => ({
  task_id: 't9', generated_at: '2026-12-19T13:00:00Z', elapsed_ms: 60000, running: false,
  stage: { key: 'plan', label: '理解与方案' },
  stages: [{ key: 'plan', label: '理解与方案', state: 'active' }],
  current_action: null, files: { proposed: plan.files, changed: [] }, verification: { total: 0, passed: 0, failed: 0, running: 0, latest: [] },
  plan_first: { mode: 'confirm', status, plan, assessment, timeout_at: '2026-12-19T13:30:00Z', adjustment: null, ...over },
});
const waitingTask = { id: 't9', repository_id: '101', kind: 'task.request', status: 'waiting_coordination', error_code: 'plan_first_confirmation', summary: '方案确认', attempt: 1, queue_seq: 1, created_at: '2026-12-19T12:50:00Z', updated_at: '2026-12-19T13:00:00Z' };

function taskPage(detail, progress, post = [201, { ok: true }]) {
  const bodies = [];
  const page = loadConsole(['static/app.js', 'static/views.js'], (method, path, body) => {
    if (body !== undefined) bodies.push({ method, path, body });
    if (method === 'POST' && path === '/api/tasks/t9/plan-first') return post;
    if (path === '/api/tasks/t9/progress') return [200, progress];
    if (path === '/api/tasks/t9/logs') return [200, { logs: [], log_page: { has_older: false, has_newer: false } }];
    if (path.includes('/roles?')) return [200, { instances: [], assignments: [], runs: [], snapshots: {} }];
    if (path.includes('/events?type=role_handoff')) return [200, { events: [] }];
    if (path.startsWith('/api/environments/')) return [404, {}];
    if (path === '/api/tasks/t9') return [200, detail];
    return [404, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  return { page, bodies };
}

test('task detail shows the plan-first summary and posts confirm, adjust and cancel decisions', async t => {
  const { page, bodies } = taskPage({ task: waitingTask, can_manage: true }, progressWith('awaiting_confirmation'));
  t.after(() => page.run('taskView.close(); clearTimeout(taskTimer);'));
  await page.run("openTask('t9')");
  page.run('clearTimeout(taskTimer)');
  assert.equal(page.run("document.querySelectorAll('#task-plan-first').length"), 1, 'plan-first checkpoint mounts exactly one container');
  const panel = page.$('task-plan-first');
  assert.equal(panel.hidden, false);
  const shown = text(panel);
  for (const label of ['方案对齐检查点', '等待人工确认', '高风险先确认', '高风险', '确认截止', '等待期间任务不会自动继续', '目标理解', '给任务详情页接入方案确认操作', '.github/workflows/release.yml', '320 行', 'changed_lines:320>=300', 'npm run check', '后端接口已上线', '控制台窄屏布局']) {
    assert.ok(shown.includes(label), label);
  }
  const find = testid => page.run(`document.querySelector('#task-plan-first [data-testid=${testid}]')`);
  assert.ok(find('task-plan-first-confirm'));
  assert.ok(find('task-plan-first-cancel'));

  find('task-plan-first-confirm').click();
  await settle();
  assert.deepEqual(bodies.filter(entry => entry.path === '/api/tasks/t9/plan-first').at(-1)?.body, { action: 'confirm' });

  find('task-plan-first-adjust').click();
  const area = find('task-plan-first-instruction');
  assert.ok(area, 'adjust opens an inline instruction field');
  area.value = '先补单测，并把工作流改动拆成单独 PR';
  area.listeners.input[0]();
  const form = find('task-plan-first-adjust-form');
  form.listeners.submit[0]({ preventDefault() {} });
  await settle();
  assert.deepEqual(bodies.filter(entry => entry.path === '/api/tasks/t9/plan-first').at(-1)?.body, { action: 'adjust', instruction: '先补单测，并把工作流改动拆成单独 PR' });

  find('task-plan-first-cancel').click();
  assert.ok(page.run("confirmView.querySelector('form')"), 'cancel asks for confirmation first');
  assert.equal(bodies.filter(entry => entry.path === '/api/tasks/t9/plan-first').length, 2, 'cancel is not posted before confirmation');
  await page.run("confirmView.querySelector('form').listeners.submit[0]({ preventDefault() {} })");
  await settle();
  assert.deepEqual(bodies.filter(entry => entry.path === '/api/tasks/t9/plan-first').at(-1)?.body, { action: 'cancel' });
  assert.equal(bodies.filter(entry => entry.path === '/api/tasks/t9/plan-first').length, 3);
});

test('plan-first actions report 400/401/403/409 errors and a timeout state stays actionable', async t => {
  const conflict = taskPage({ task: waitingTask, can_manage: true }, progressWith('awaiting_confirmation'), [409, { error: 'task_not_awaiting_plan' }]);
  t.after(() => conflict.page.run('taskView.close(); clearTimeout(taskTimer);'));
  await conflict.page.run("openTask('t9')");
  conflict.page.run('clearTimeout(taskTimer)');
  conflict.page.run("document.querySelector('#task-plan-first [data-testid=task-plan-first-confirm\]').click()");
  await settle();
  assert.match(text(conflict.page.$('task-plan-first')), /任务已不在等待方案确认状态/);
  const errorTexts = conflict.page.run(`[
    planFirstErrorText({status:400, code:'plan_first_adjustment_required'}),
    planFirstErrorText({status:400, code:'invalid_plan_first_instruction'}),
    planFirstErrorText({status:401}),
    planFirstErrorText({status:403}),
    planFirstErrorText({status:409})
  ]`);
  assert.match(errorTexts[0], /请填写调整说明/);
  assert.match(errorTexts[1], /16000 字/);
  assert.match(errorTexts[2], /登录已过期/);
  assert.match(errorTexts[3], /无权处理/);
  assert.match(errorTexts[4], /不在等待方案确认状态/);

  const timeoutTask = { ...waitingTask, status: 'needs_help', error_code: 'plan_first_timeout' };
  const timeout = taskPage({ task: timeoutTask, can_manage: true }, progressWith('needs_decision'));
  t.after(() => timeout.page.run('taskView.close(); clearTimeout(taskTimer);'));
  await timeout.page.run("openTask('t9')");
  timeout.page.run('clearTimeout(taskTimer)');
  const timedOut = text(timeout.page.$('task-plan-first'));
  assert.match(timedOut, /确认超时 · 需人工决定/);
  assert.match(timedOut, /超过 30 分钟/);
  assert.match(timedOut, /不会自动确认或继续运行/);
  assert.ok(timeout.page.run("document.querySelector('#task-plan-first [data-testid=task-plan-first-confirm\]')"));

  const readonly = taskPage({ task: waitingTask, can_manage: false }, progressWith('awaiting_confirmation'));
  t.after(() => readonly.page.run('taskView.close(); clearTimeout(taskTimer);'));
  await readonly.page.run("openTask('t9')");
  readonly.page.run('clearTimeout(taskTimer)');
  assert.match(text(readonly.page.$('task-plan-first')), /当前账号只读/);
  assert.ok(!readonly.page.run("document.querySelector('#task-plan-first [data-testid=task-plan-first-confirm]')"));
});

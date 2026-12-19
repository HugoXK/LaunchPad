import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const text = node => [node.textContent, ...node.children.map(text)].filter(Boolean).join('\n');

function taskPage(detail, logs) {
  const requests = [], bodies = [];
  const page = loadConsole(['static/app.js', 'static/views.js'], (method, path, body) => {
    requests.push(`${method} ${path}`);
    if (body !== undefined) bodies.push({ method, path, body });
    if (path === '/api/tasks/t9/steering' && method === 'POST') return [201, { guidance_id: 'g1', status: 'pending', task_id: 't9' }];
    if (path === '/api/tasks/t9/logs') return [200, { logs, log_page: { has_older: false, has_newer: false } }];
    if (path.includes('/roles?')) return [200, { instances: [], assignments: [], runs: [], snapshots: {} }];
    if (path.includes('/events?type=role_handoff')) return [200, { events: [] }];
    if (path.startsWith('/api/environments/')) return [404, {}];
    if (path === '/api/tasks/t9') return [200, detail];
    return [404, {}];
  });
  page.run("scroller = node => node; taskMetricsCard = () => element('section','');");
  return { page, requests, bodies };
}

const runningTask = { id: 't9', repository_id: '101', kind: 'task.request', status: 'running', phase: 'model', summary: '验证运行中指导', attempt: 1, queue_seq: 1, created_at: '2026-12-19T06:30:00Z', updated_at: '2026-12-19T06:55:00Z' };
const logs = [
  { id: 'l1', task_id: 't9', created_at: '2026-12-19T07:00:00Z', content: JSON.stringify({ type: 'steering', phase: 'submitted', instruction: '不要改 A 模块，改用 B 接口', actor: 'u-1', source: 'console', detail: '操作者提交运行中指导，将不修改任务契约，在下一个安全工具回合投递。' }) },
  { id: 'l2', task_id: 't9', created_at: '2026-12-19T07:01:00Z', content: JSON.stringify({ type: 'steering', phase: 'absorbed', role: 'dev', instruction: '不要改 A 模块，改用 B 接口', actor: 'role:dev', source: 'executing_role_reply', summary: '调整摘要：先补单测，再改用 B 接口', attempt: 1 }) },
];

test('a running task offers live steering to a manager and posts guidance to the steering endpoint', async t => {
  const { page, requests, bodies } = taskPage({ task: runningTask, can_manage: true }, logs);
  t.after(() => page.run('taskView.close(); clearTimeout(taskTimer);'));
  await page.run("openTask('t9')");
  page.run('clearTimeout(taskTimer)');
  const actions = text(page.$('task-actions'));
  assert.match(actions, /运行中指导/);
  const steer = page.run("document.querySelectorAll('#task-actions button').find(b => b.dataset.testid === 'task-steering-open')");
  assert.ok(steer, 'steering entry is present');
  assert.equal(steer.textContent, '运行中指导');
  steer.click();
  const form = page.run("confirmView.querySelector('form')");
  assert.ok(form, 'steering opens the confirmation dialog with guidance input');
  assert.match(text(form.querySelector('h2')), /运行中指导/);
  const input = form.querySelector('input');
  assert.ok(input);
  input.value = '先补单元测试，再重构';
  await page.run("confirmView.querySelector('form').listeners.submit[0]({ preventDefault() {} })");
  const posted = bodies.find(entry => entry.method === 'POST' && entry.path === '/api/tasks/t9/steering');
  assert.deepEqual(posted?.body, { instruction: '先补单元测试，再重构' });
  assert.ok(requests.includes('POST /api/tasks/t9/steering'));
});

test('a reader or a terminal task has no steering entry, and the timeline shows steering phases with actor and source', async t => {
  const reader = taskPage({ task: runningTask, can_manage: false }, logs);
  t.after(() => reader.page.run('taskView.close(); clearTimeout(taskTimer);'));
  await reader.page.run("openTask('t9')");
  reader.page.run('clearTimeout(taskTimer)');
  assert.doesNotMatch(text(reader.page.$('task-actions')), /运行中指导/);

  const done = taskPage({ task: { ...runningTask, status: 'completed', phase: 'done' }, can_manage: true }, logs);
  t.after(() => done.page.run('taskView.close(); clearTimeout(taskTimer);'));
  await done.page.run("openTask('t9')");
  done.page.run('clearTimeout(taskTimer)');
  assert.doesNotMatch(text(done.page.$('task-actions')), /运行中指导/);
  const timeline = text(done.page.$('timeline'));
  for (const label of ['运行中指导', '已提交', '执行角色已吸收', '不要改 A 模块，改用 B 接口', '操作者：u-1', '来源：控制台', '操作者：角色 dev', '来源：执行角色回复', '调整摘要：先补单测，再改用 B 接口']) {
    assert.ok(timeline.includes(label), label);
  }
});

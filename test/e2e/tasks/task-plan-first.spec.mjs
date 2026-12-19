import { test, expect } from '@playwright/test';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { seed } from '../../fixtures/store.mjs';
import { consoleSave, consoleSaveStatus } from '../helpers/console-save.mjs';

async function fixture() {
  const manager = { call: async (_method, path) => ({ repository_id: path.split('/')[3], generation: 1, state: 'ready', desired: 'ready', revision: 1, computer: {} }) };
  const h = await harness(undefined, manager, store => ({ engine: new TaskEngine(store, manager) }));
  const { admin, password } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await admin('/api/repositories/101/policy', 'PATCH', { delivery_gates: { pull_request_qa: true, plan_first_mode: 'confirm' } });
  return { h, admin, password };
}

const plan = {
  understanding: '给任务详情页接入方案确认操作',
  files: ['static/views/task-plan-first.js', '.github/workflows/ci.yml'],
  estimated_changed_lines: 320,
  verification: ['npm run check'],
  assumptions: ['后端接口已上线'],
  uncertainties: ['窄屏布局'],
  risk_types: [],
};
const assessment = { high_risk: true, changed_files: 2, estimated_changed_lines: 320, reasons: ['changed_lines:320>=300', 'protected_path:workflow'], files: plan.files, risk_types: [] };
const planRecord = { plan, assessment, mode: 'confirm', accepted: false, requires_confirmation: true, created_at: '2026-12-19T13:00:00Z', timeout_at: '2026-12-19T13:30:00Z' };

async function seedTask(h, id, status, errorCode, number) {
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,error_code,priority,summary,object_number,phase,input,created_at,updated_at) VALUES(?,'101','task.request',?,?,'P1','方案确认测试',?,'model',?,'2026-12-19T13:00:00Z','2026-12-19T13:00:00Z')",
    id, status, errorCode, number, JSON.stringify({ target: { type: 'issue', number }, intent: 'development' }));
  await h.store.pg.sql`INSERT INTO task_history(task_id,type,data,created_at,actor) VALUES(${id},'plan_first_plan',${JSON.stringify(planRecord)},'2026-12-19T13:00:00Z','role:manager')`;
}

async function login(page, url, password, hash) {
  await page.goto(url + hash);
  await page.getByLabel('用户名', { exact: true }).fill('administrator');
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}

test('task detail shows the plan-first checkpoint and confirms or cancels decisions', async ({ page }) => {
  test.setTimeout(90000);
  const f = await fixture();
  try {
    await seedTask(f.h, 't-pf', 'waiting_coordination', 'plan_first_confirmation', 501);
    await seedTask(f.h, 't-pf-timeout', 'needs_help', 'plan_first_timeout', 502);
    await f.h.store.pg.sql`INSERT INTO task_history(task_id,type,data,created_at,actor) VALUES('t-pf-timeout','plan_first_timeout',${JSON.stringify({ timeout_ms: 1800000 })},'2026-12-19T13:30:00Z','framework')`;
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, f.h.admin, f.password, '/#/tasks/t-pf');
    const panel = page.locator('#task-plan-first');
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('方案对齐检查点');
    await expect(panel).toContainText('等待人工确认');
    await expect(panel).toContainText('给任务详情页接入方案确认操作');
    await expect(panel).toContainText('.github/workflows/ci.yml');
    await expect(panel).toContainText('等待期间任务不会自动继续');
    await panel.getByTestId('task-plan-first-confirm').click();
    await expect.poll(async () => {
      const rows = await f.h.store.pg.sql`SELECT data FROM task_history WHERE task_id='t-pf' AND type='plan_first_decision' ORDER BY id DESC LIMIT 1`;
      return rows[0]?.data || '';
    }).toContain('"action":"confirm"');

    await page.goto(f.h.admin + '/#/tasks/t-pf-timeout');
    const timeoutPanel = page.locator('#task-plan-first');
    await expect(timeoutPanel).toContainText('确认超时 · 需人工决定');
    await expect(timeoutPanel).toContainText('不会自动确认或继续运行');
    await expect(timeoutPanel).toContainText('确认截止');
    await timeoutPanel.getByTestId('task-plan-first-cancel').click();
    await page.getByRole('dialog').getByRole('button', { name: '确认取消', exact: true }).click();
    await expect.poll(async () => {
      const row = (await f.h.store.pg.sql`SELECT status,error_code FROM tasks WHERE id='t-pf-timeout'`)[0];
      return `${row?.status}:${row?.error_code}`;
    }).toBe('cancelled:plan_first_cancelled');
    await expect(page.locator('#task-plan-first')).toContainText('已取消任务');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally {
    await f.h.stop();
  }
});

test('project delivery gates show and save plan_first_mode through the settings form', async ({ page }) => {
  test.setTimeout(90000);
  const f = await fixture();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, f.h.admin, f.password, '/#/projects/101/basic');
    const select = page.getByTestId('policy-plan-first-mode');
    await expect(select).toBeVisible();
    await expect(select).toHaveValue('confirm');
    await select.selectOption('transparent');
    await expect(consoleSaveStatus(page)).toContainText('有未保存的更改');
    await consoleSave(page).click();
    await expect.poll(async () => (await f.admin('/api/repositories/101/policy')).value.policy.delivery_gates.plan_first_mode).toBe('transparent');
    await page.reload();
    await expect(page.getByTestId('policy-plan-first-mode')).toHaveValue('transparent');
  } finally {
    await f.h.stop();
  }
});

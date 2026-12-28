import { test, expect } from '@playwright/test';
import { managementFixture } from '../fixtures/management-fixture.mjs';
import { switchConsoleProject } from './helpers/console-scope-picker.mjs';

// Temporary: base (main) full-app screenshots for the #355 review evidence. Not committed.
const OUT = process.env.SHOT_DIR || '.tmp/shots';

test('base full-app screenshots (main, before #355)', async ({ page }) => {
  test.setTimeout(300_000);
  const f = await managementFixture();
  try {
    f.modelState.respond = async (body, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chunk = (delta, finish = null) => res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n');
      chunk({ content: '任务在等待项目电脑就绪。' });
      chunk({}, 'stop');
      res.end('data: [DONE]\n\n');
    };
    const login = async () => {
      const user = page.getByLabel('用户名', { exact: true });
      if (await user.isVisible().catch(() => false)) {
        await user.fill('administrator');
        await page.getByLabel('密码', { exact: true }).fill(f.password);
        await page.getByRole('button', { name: '登录', exact: true }).click();
      }
    };
    let sent = false;
    for (const [width, height, tag] of [[1440, 900, '1440'], [390, 844, '390']]) {
      await page.setViewportSize({ width, height });
      await page.goto(f.h.admin + '/#/management');
      await login();
      await switchConsoleProject(page, '101');
      const message = page.getByLabel('管理消息', { exact: true });
      await expect(message).toBeVisible({ timeout: 20_000 });
      if (!sent) {
        await message.fill('任务现在什么状态？');
        await page.getByRole('button', { name: '发送', exact: true }).click();
        sent = true;
      }
      const feed = page.getByRole('log', { name: '管理会话记录' });
      await expect(feed).toContainText('任务在等待项目电脑就绪。', { timeout: 30_000 });
      await page.screenshot({ path: `${OUT}/base-management-${tag}.png`, fullPage: true });
      for (const [hash, name] of [['#/workbench', 'workbench'], ['#/conversations', 'conversations'], ['#/projects', 'projects']]) {
        await page.goto(f.h.admin + '/' + hash);
        await page.waitForTimeout(1500);
        await page.screenshot({ path: `${OUT}/base-${name}-${tag}.png`, fullPage: true });
      }
    }
  } finally { await f.close(); }
});

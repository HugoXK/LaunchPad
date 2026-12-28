import { test, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { managementFixture } from '../fixtures/management-fixture.mjs';

// Temporary: head settings page in its routed state (preference saved) for the #355 review evidence. Not committed.
const OUT = process.env.SHOT_DIR || '.tmp/shots';

async function pairedDevice(f) {
  const created = await f.admin('/api/personal-assistant/devices', 'POST', { label: '工作电脑', harness: 'codex' });
  const response = await fetch(f.h.admin + '/personal-executors/pair', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairing_token: created.value.pairing_token, harness: 'codex', cli_version: 'codex-cli 0.0.0-test', protocol_version: 1 }),
  });
  const value = await response.json();
  const hello = await fetch(f.h.admin + '/personal-executors/hello', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${value.token}` },
    body: JSON.stringify({ cli_version: 'codex-cli 0.0.0-test', protocol_version: 1 }),
  });
  assert(hello.ok);
  return { id: created.value.device.id, token: value.token, epoch: (await hello.json()).epoch };
}

test('head settings page, routing preference saved', async ({ page }) => {
  test.setTimeout(300_000);
  const f = await managementFixture();
  try {
    await pairedDevice(f);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.h.admin + '/#/identity/assistant');
    const user = page.getByLabel('用户名', { exact: true });
    if (await user.isVisible().catch(() => false)) {
      await user.fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(f.password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
    }
    const panel = page.locator('#identity-panel');
    await expect(panel.getByRole('heading', { name: '个人本机执行器' })).toBeVisible({ timeout: 20_000 });
    await panel.getByLabel('个人本机执行器').check();
    await panel.getByRole('button', { name: '保存偏好' }).click();
    await expect(panel.getByText('偏好已保存，Web 控制台的新消息将按此路由。')).toBeVisible({ timeout: 20_000 });
    for (const [width, height, tag] of [[1440, 900, '1440'], [390, 844, '390']]) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(600);
      await page.screenshot({ path: `${OUT}/head-settings-routed-${tag}.png`, fullPage: true });
    }
  } finally { await f.close(); }
});

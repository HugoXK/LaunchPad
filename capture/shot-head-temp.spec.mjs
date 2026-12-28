import { test, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { managementFixture } from '../fixtures/management-fixture.mjs';

// Temporary: head full-app screenshots for the #355 review evidence. Not committed.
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
  return { id: created.value.device.id, token: value.token, epoch: (await hello.json()).epoch };
}
async function claimTurn(f, device) {
  const poll = await (await fetch(f.h.admin + '/personal-executors/turns?epoch=' + device.epoch, { headers: { Authorization: `Bearer ${device.token}` } })).json();
  return poll.turn;
}
async function deviceEvent(f, device, turn, seq, type, fields = {}) {
  const response = await fetch(f.h.admin + `/personal-executors/turns/${turn.id}/events`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${device.token}` },
    body: JSON.stringify({ epoch: device.epoch, lease_token: turn.lease_token, seq, type, ...fields }),
  });
  assert(response.ok);
}

test('head full-app screenshots (#355)', async ({ page }) => {
  test.setTimeout(600_000);
  const f = await managementFixture();
  try {
    const device = await pairedDevice(f);
    const login = async () => {
      const user = page.getByLabel('用户名', { exact: true });
      if (await user.isVisible().catch(() => false)) {
        await user.fill('administrator');
        await page.getByLabel('密码', { exact: true }).fill(f.password);
        await page.getByRole('button', { name: '登录', exact: true }).click();
      }
    };
    const sizes = [[1440, 900, '1440'], [390, 844, '390']];

    // The new settings page with a paired, online device.
    for (const [width, height, tag] of sizes) {
      await page.setViewportSize({ width, height });
      await page.goto(f.h.admin + '/#/identity/assistant');
      await login();
      const panel = page.locator('#identity-panel');
      await expect(panel.getByRole('heading', { name: '个人本机执行器' })).toBeVisible({ timeout: 20_000 });
      await expect(panel.getByText('工作电脑 · Codex CLI', { exact: true })).toBeVisible({ timeout: 20_000 });
      await page.screenshot({ path: `${OUT}/head-settings-paired-${tag}.png`, fullPage: true });
    }

    // Route the console to the device from the page itself, then let the device answer one turn.
    await page.setViewportSize({ width: 1440, height: 900 });
    const panel = page.locator('#identity-panel');
    await panel.getByLabel('个人本机执行器').check();
    await panel.getByRole('button', { name: '保存偏好' }).click();
    await expect(panel.getByText('偏好已保存，Web 控制台的新消息将按此路由。')).toBeVisible({ timeout: 20_000 });

    await page.goto(f.h.admin + '/#/management');
    const note = page.locator('.management-executor-note');
    await expect(note).toContainText('执行方式：个人本机执行器', { timeout: 20_000 });
    const message = page.getByLabel('管理消息', { exact: true });
    await expect(message).toBeVisible({ timeout: 20_000 });
    await message.fill('任务现在什么状态？');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    const turn = await claimTurn(f, device);
    await deviceEvent(f, device, turn, 1, 'started');
    await deviceEvent(f, device, turn, 2, 'text', { delta: '正在读取任务状态' });
    const feed = page.getByRole('log', { name: '管理会话记录' });
    await expect(feed).toContainText('正在读取任务状态', { timeout: 20_000 });
    await deviceEvent(f, device, turn, 3, 'completed', { text: '任务在等待项目电脑就绪。' });
    await expect(feed).toContainText('任务在等待项目电脑就绪。', { timeout: 20_000 });
    for (const [width, height, tag] of sizes) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(800);
      await page.screenshot({ path: `${OUT}/head-conversation-online-${tag}.png`, fullPage: true });
    }

    // The device goes away: the failure names the fix and links the settings page.
    await page.setViewportSize({ width: 1440, height: 900 });
    await f.h.store.pg.sql`UPDATE personal_executors SET last_seen_at=now()-interval '90 seconds' WHERE id=${device.id}`;
    // The note is fetched when the panel is built, so a same-address goto would keep the old status: reload for real.
    await page.reload();
    await expect(page.locator('.management-executor-note')).toContainText('离线', { timeout: 20_000 });
    await page.getByLabel('管理消息', { exact: true }).fill('再检查一次');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.getByRole('log', { name: '管理会话记录' })).toContainText('个人本机执行器不在线', { timeout: 20_000 });
    for (const [width, height, tag] of sizes) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(800);
      await page.screenshot({ path: `${OUT}/head-conversation-offline-${tag}.png`, fullPage: true });
    }

    // Navigation pages, for the base/head comparison of the shell.
    for (const [width, height, tag] of sizes) {
      await page.setViewportSize({ width, height });
      for (const [hash, name] of [['#/workbench', 'workbench'], ['#/projects', 'projects'], ['#/conversations', 'conversations']]) {
        await page.goto(f.h.admin + '/' + hash);
        await page.waitForTimeout(1500);
        await page.screenshot({ path: `${OUT}/head-${name}-${tag}.png`, fullPage: true });
      }
    }
  } finally { await f.close(); }
});

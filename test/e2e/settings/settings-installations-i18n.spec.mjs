import { test, expect } from '@playwright/test';
import { identityFixture } from '../../fixtures/identity-fixture.mjs';
import { selectLocale } from '../helpers/console-navigation.mjs';

// #527 slice: global settings → installation archive (list and detail), together with the App permission check those
// pages draw once the App that owns an installation is registered with credentials. The archive and the widget both read
// static/i18n.js now, so an English console names them in English. Every case reads the same route at each width and
// counts the CJK words that survive the switch: one Chinese label left behind is the defect this spec guards, and the
// width loop keeps a reading taken at the default 1280x720 from standing in for the narrow layout.
const viewports = [[1440, 900], [768, 1024], [390, 844]];
const at = '2026-11-19T09:00:00Z';
// App 123 is the account identityFixture registers with a private key, so the archive draws the shared App permission
// check widget (static/onboarding/permissions.js) on the list card and in the detail's App section. The widget is part of
// this slice: its button, its report and the feature names inside it are the words an English console must not leave in
// Chinese.
const archive = {
  target: { login: 'fixture-org', id: 77, type: 'Organization' },
  installation: { github_host: 'github.com', app_id: 123, installation_id: 77 },
  permissions: { contents: 'read' },
  status: 'active', repository_selection: 'selected', completeness: 'complete', last_success_at: at,
  projection_version: 4, scope_version: 2, permissions_version: 1,
  evidence: { creation_event_id: 'ev-1', sender: { login: 'fixture-sender', id: 5 },
    requester: { login: 'fixture-requester', id: 6 }, approval: { label: 'fixture-approver' }, history_missing: false }
};
const detail = {
  target: { login: 'fixture-org' }, installation: { installation_id: 77, app_id: 123 },
  status: 'active', repository_selection: 'selected', completeness: 'complete', last_success_at: at, execution_blocked: false,
  projection_version: 4, scope_version: 2, permissions_version: 1, permissions: { contents: 'read' },
  evidence: { sender: { login: 'fixture-sender', id: 5 }, requester: { login: 'fixture-requester', id: 6 },
    approval: { label: 'fixture-approver' }, history_missing: false }
};
// The App check reads the App definition from GitHub, so the fixture answers with a report that exercises every branch:
// two missing baseline permissions, two missing events, one permission and one event that only some features need.
const report = {
  ok: false,
  app: {
    slug: 'fixture-app', owner: 'fixture',
    missing: [{ permission: 'actions', required: 'write', current: null }, { permission: 'statuses', required: 'write', current: 'read' }],
    missing_events: ['issue_comment', 'pull_request_review'],
    gaps: [
      { kind: 'permission', name: 'actions', required: 'write', current: null, features: ['ci_reads', 'board', 'release', 'actions_failures', 'actions_dispatch'] },
      { kind: 'permission', name: 'statuses', required: 'write', current: 'read', features: ['ci_reads', 'ci_checks'] },
      { kind: 'event', name: 'issue_comment', features: ['review', 'development'] },
      { kind: 'event', name: 'pull_request_review', features: ['review', 'development'] },
      { kind: 'permission', name: 'workflows', required: 'write', current: null, features: ['ci_changes'] },
      { kind: 'event', name: 'workflow_run', features: ['actions_failures'] },
    ],
    feature_gaps: [{ kind: 'permission', name: 'workflows', required: 'write', current: null, features: ['ci_changes'] },
      { kind: 'event', name: 'workflow_run', features: ['actions_failures'] }],
    settings_url: 'https://github.com/organizations/fixture/settings/apps/fixture-app/permissions'
  }
};
// The archive endpoints answer from this fixture: the list, one snapshot, its repositories and its deliveries. A sync
// request is accepted without a GitHub call, so the button's own text is what the case reads. The permission check is
// answered by `report` for the same reason: the widget's words, not GitHub's, are under test.
async function stubArchive(page, accountId = 'acc-1') {
  const connections = {
    contract_version: 1,
    summary: {
      accounts: 1,
      github_apps: 1,
      bot_accounts: 0,
      organizations: 1,
      mounted_organizations: 1,
      repositories: 1,
      mounted_repositories: 1,
      registered_projects: 1,
      enabled_projects: 1,
      unmatched_installations: 0,
    },
    accounts: [{
      id: accountId,
      name: 'Test account',
      type: 'github_app',
      app_id: '123',
      actor_login: null,
      app_slug: 'fixture-app',
      app_permissions_url: 'https://github.com/organizations/fixture/settings/apps/fixture-app/permissions',
      scope_owner_id: null,
      scope_owner_login: null,
      created_by: null,
      created_by_name: null,
      credentials_configured: true,
      created_at: at,
      endpoints: [{ id: 'ep-1', webhook_path: `/hooks/github/${accountId}/ep-1`, secret_configured: true }],
      installations: [],
      project_count: 1,
      sync: { synced_at: at, error: null, repositories: 1 },
      organization_count: 1,
      total_organization_count: 1,
      suspended_organization_count: 0,
      deleted_organization_count: 0,
      repository_count: 1,
      registered_project_count: 1,
      enabled_project_count: 1,
      covered_registered_count: 1,
      attention_count: 0,
      organizations: [{
        key: 'github.com/123/77',
        kind: 'installation',
        has_archive: true,
        installation_id: '77',
        installation_ref: 'github.com/123/77',
        github_host: 'github.com',
        app_id: '123',
        target_id: '77',
        target_login: 'fixture-org',
        target_type: 'Organization',
        trusted: false,
        status: 'active',
        completeness: 'complete',
        repository_selection: 'selected',
        execution_blocked: false,
        last_success_at: at,
        error: null,
        permissions: { contents: 'read' },
        events: ['issues'],
        projection_version: 4,
        scope_version: 2,
        permissions_version: 1,
        evidence: archive.evidence,
        access_gaps: [
          { kind: 'permission', name: 'workflows', required: 'write', current: null, features: ['ci_changes'] },
          { kind: 'event', name: 'push', features: ['board'] },
          { kind: 'event', name: 'release', features: ['board'] },
        ],
        permissions_checked_at: at,
        permissions_stale: false,
        repository_count: 1,
        total_repository_count: 1,
        registered_project_count: 1,
        enabled_project_count: 1,
        covered_registered_count: 1,
        repositories: [{
          repository_id: '101',
          full_name: 'fixture/project-101',
          owner_id: '77',
          owner_login: 'fixture-org',
          private: true,
          present: true,
          hidden: false,
          last_success_at: at,
          registered: true,
          enabled: true,
          bound_account_id: accountId,
          bound_account_name: 'Test account',
          bound_here: true,
        }],
      }],
    }],
    unmatched_installations: [],
  };
  await page.route('**/api/github/connections', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(connections) }));
  await page.route('**/api/accounts/*/permissions', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(report) }));
  await page.route('**/api/installations/archive**', route => {
    const url = new URL(route.request().url()), path = url.pathname, send = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (route.request().method() === 'POST') return send({ ok: true });
    if (path === '/api/installations/archive') return send({ installations: [archive] });
    if (path.endsWith('/repositories')) return send({ repositories: [{ full_name: 'fixture/project-101', private: true, last_success_at: at }] });
    if (path.endsWith('/events')) return send({ events: [{ received_at: at, event: 'installation_repositories', action: 'added', sender: { login: 'fixture-sender', id: 5 }, requester: null, evidence_type: 'signed', signature_verified: true }] });
    return send({ installation: detail });
  });
}
async function signIn(page, f, hash) {
  await page.goto(f.h.admin + hash);
  await page.getByLabel('用户名', { exact: true }).fill('administrator');
  await page.getByLabel('密码', { exact: true }).fill(f.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}
const panel = page => page.locator('#settings-panel');
const cjkWords = text => text.match(/[^\s]*[\u4e00-\u9fff][^\s]*/g) || [];
// The switch redraws the whole card from the archive read, so wait for the English card rather than the pointer: the
// marker word only exists once the redraw has landed, and the shell's own loading placeholder is gone by then.
async function switchToEnglish(page, marker) {
  await selectLocale(page, 'English');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(panel(page)).toContainText(marker);
  await expect(panel(page).getByText('正在加载…')).toHaveCount(0);
}
test('English 界面：统一 GitHub 连接页与展开安装档案不再出现中文', async ({ page }) => {
  const f = await identityFixture(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await stubArchive(page, f.a.id);
    await signIn(page, f, '/#/settings/installations');
    await expect(page).toHaveURL(/#\/settings\/github$/);
    await expect(panel(page).locator('.side-card').first()).toBeVisible();
    await switchToEnglish(page, 'Bots, organizations & repositories');
    await expect(panel(page).locator('.side-card').first()).toBeVisible();
    // Expand all 3 levels (Bot -> Organization -> Repository + installation archive evidence).
    await panel(page).getByTestId('github-toggle-all').click();
    await expect(panel(page)).toContainText('Connections & authorization evidence');
    const orgGuide = panel(page).locator('.gh-org-drawer').getByTestId('github-gap-guidance');
    await expect(orgGuide).toContainText('The bot cannot push branches that change .github/workflows, so it cannot open those PRs');
    await expect(orgGuide).toContainText('Board extensions bound to push do not trigger automatically when a branch is pushed');
    await expect(orgGuide).toContainText('Board extensions bound to release do not trigger automatically when a release is published');
    await expect(orgGuide).toContainText('Workflows: set to Read and write (currently No access)');
    await expect(orgGuide).toContainText('Review request');
    await expect(orgGuide).toContainText('Accept new permissions');
    await expect(orgGuide.getByRole('link', { name: "Open the App's Permissions & events" })).toHaveAttribute('href', 'https://github.com/organizations/fixture/settings/apps/fixture-app/permissions');
    await expect(orgGuide.getByRole('link', { name: 'Open the fixture-org installation settings' })).toHaveAttribute('href', 'https://github.com/organizations/fixture-org/settings/installations/77');
    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height });
      await expect(panel(page).getByText('正在加载…')).toHaveCount(0);
      const left = cjkWords(await panel(page).innerText());
      expect(left, `Chinese text left in the unified GitHub connections view at ${width}px`).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `horizontal overflow at ${width}px`).toBe(true);
      // The expanded tree keeps every installation archive fact and link in English.
      for (const word of ['Status', 'Scope', 'Completeness', 'Last successful sync', 'View installation details', 'fixture/project-101']) {
        await expect(panel(page)).toContainText(word);
      }
    }
    // The settings nav lives in the shell's secondary nav once the page is drawn, with no redundant GitHub subtabs.
    await page.setViewportSize({ width: 1440, height: 900 });
    const secondary = page.locator('#console-secondary-nav');
    await expect(secondary.locator('.project-nav')).toBeVisible();
    await expect(secondary).toContainText('GitHub');
    await expect(secondary).toContainText('Connectivity');
    await expect(secondary).not.toContainText('安装档案');
    await expect(panel(page).getByTestId('settings-tab-github-installations')).toHaveCount(0);
    // The App permission check drawn inside the expanded account drawer is English, including permission/event/feature names.
    const widget = panel(page).locator('.permission-check').first();
    await widget.getByRole('button', { name: 'Check permissions and events', exact: true }).click();
    const result = widget.locator('.permission-result');
    await expect(result).toContainText('Actions: set to Read and write (currently No access)');
    await expect(result).toContainText('Subscribe to events: tick Issue comment');
    await expect(result).toContainText('Subscribe to events: tick Pull request review');
    await expect(result).toContainText('Comments on Issues and PRs do not trigger review follow-up');
    // A feature gap usually names one feature, so the sentence has to read as well for one as for many.
    await expect(result).toContainText('Workflows: set to Read and write (currently No access)');
    await expect(result).toContainText('The bot cannot push branches that change .github/workflows, so it cannot open those PRs');
    await expect(result).toContainText('Subscribe to events: tick Workflow run');
    await expect(result).toContainText('This is an event subscription, not the Workflows permission');
    await expect(result).toContainText('Review request');
    await expect(result).toContainText('Accept new permissions');
    await expect(result.getByRole('link', { name: "Open the App's Permissions & events" })).toHaveAttribute('href', report.app.settings_url);
    expect(cjkWords(await result.innerText()), 'Chinese text left in the English permission report').toEqual([]);
    // Measure widths with the full tree and permission report open.
    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height });
      await expect(result).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `horizontal overflow with the report open at ${width}px`).toBe(true);
      expect(cjkWords(await panel(page).innerText()), `Chinese text left with the report open at ${width}px`).toEqual([]);
    }
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});
test('English 界面：安装档案详情不再出现中文', async ({ page }) => {
  const f = await identityFixture(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await stubArchive(page, f.a.id);
    await signIn(page, f, '/#/settings/installations/github.com/123/77');
    await expect(panel(page).locator('table.rule-table')).toHaveCount(2);
    await switchToEnglish(page, 'Connection detail');
    await expect(panel(page).locator('table.rule-table')).toHaveCount(2);
    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height });
      await expect(panel(page).getByText('正在加载…')).toHaveCount(0);
      const left = cjkWords(await panel(page).innerText());
      expect(left, `Chinese text left in the installation detail at ${width}px`).toEqual([]);
    }
    // The facts, the repository table's headers and the sync control are the same English words the console uses.
    for (const word of ['Status', 'Scope', 'Completeness', 'Last successful sync', 'Execution', 'Repository', 'Private', 'Re-sync']) {
      await expect(panel(page)).toContainText(word);
    }
    // The App section's check opens an English report here too, and the control that queues a re-sync still works.
    const widget = panel(page).locator('.permission-check').first();
    await widget.getByRole('button', { name: 'Check permissions and events', exact: true }).click();
    await expect(widget.locator('.permission-result')).toContainText('Actions: set to Read and write (currently No access)');
    expect(cjkWords(await widget.locator('.permission-result').innerText()), 'Chinese text left in the English detail report').toEqual([]);
    await panel(page).getByRole('button', { name: 'Re-sync' }).click();
    await expect(panel(page)).toContainText('queued');
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});
test('English 界面：账号展开区的权限检查报告不再出现中文', async ({ page }) => {
  const f = await identityFixture(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await stubArchive(page, f.a.id);
    await signIn(page, f, '/#/settings/accounts');
    const row = page.locator('#settings-panel tr.gh-account-row', { hasText: 'Test account' });
    await expect(row).toBeVisible();
    await row.locator('.gh-tree-toggle').click();
    const drawer = page.locator('#settings-panel .gh-account-drawer').first();
    await expect(drawer.locator('.permission-check')).toBeVisible();
    await selectLocale(page, 'English');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(drawer.locator('.permission-check').getByRole('button', { name: 'Check permissions and events', exact: true })).toBeVisible();
    await drawer.locator('.permission-check button').first().click();
    const result = drawer.locator('.permission-result');
    await expect(result).toContainText('Actions: set to Read and write (currently No access)');
    await expect(result).toContainText('Subscribe to events: tick Issue comment');
    await expect(result).toContainText('The bot cannot push branches that change .github/workflows');
    await expect(result).toContainText('Runs cannot be read to generate failure events');
    await expect(result).toContainText("Open the App's Permissions & events");
    expect(cjkWords(await result.innerText()), 'Chinese text left in the English account-row report').toEqual([]);
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await expect(result).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `horizontal overflow on the account drawer at ${width}px`).toBe(true);
    }
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});
test('中文界面：统一 GitHub 连接页与安装档案详情原文清晰且无未翻译键', async ({ page }) => {
  const f = await identityFixture(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await stubArchive(page, f.a.id);
    await signIn(page, f, '/#/settings/installations');
    await expect(panel(page).locator('.side-card').first()).toBeVisible();
    await panel(page).getByTestId('github-toggle-all').click();
    const orgGuide = panel(page).locator('.gh-org-drawer').getByTestId('github-gap-guidance');
    await expect(orgGuide).toContainText('推不了改动 .github/workflows 的 bot 分支，这类 PR 开不出来');
    await expect(orgGuide).toContainText('绑定 push 的看板扩展不会在分支推送时自动触发');
    await expect(orgGuide).toContainText('绑定 release 的看板扩展不会在发布事件时自动触发');
    await expect(orgGuide).toContainText('Workflows：设为可读写（Read and write）；当前没有这项权限（No access）');
    await expect(orgGuide).toContainText('Review request');
    await expect(orgGuide).toContainText('Accept new permissions');
    await expect(orgGuide.getByRole('link', { name: '打开 fixture-org 的安装配置页' })).toHaveAttribute('href', 'https://github.com/organizations/fixture-org/settings/installations/77');
    await expect(orgGuide).not.toContainText('缺少授权或事件：');
    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height });
      for (const word of ['机器人与组织仓库', '挂载的组织与安装', '挂载的仓库', '项目接入与授权证据', '所属账号', '状态', '最近成功同步', '查看安装详情']) {
        await expect(panel(page)).toContainText(word);
      }
      expect(await panel(page).innerText(), `a raw dictionary key is visible at ${width}px`).not.toContain('settings.installations.');
      expect(await panel(page).innerText(), `a raw github key is visible at ${width}px`).not.toContain('settings.github.');
    }
    // The Chinese widget uses the same structured guidance and keeps GitHub's own control names in English.
    await page.setViewportSize({ width: 1440, height: 900 });
    const widget = panel(page).locator('.permission-check').first();
    await widget.getByRole('button', { name: '检查权限和事件订阅', exact: true }).click();
    const result = widget.locator('.permission-result');
    await expect(result).toContainText('Actions：设为可读写（Read and write）；当前没有这项权限（No access）');
    await expect(result).toContainText('Subscribe to events：勾选 Issue comment');
    await expect(result).toContainText('Subscribe to events：勾选 Pull request review');
    await expect(result).toContainText('App 所有者打开该 App 的 Permissions & events');
    await expect(result).toContainText('Workflows：设为可读写（Read and write）；当前没有这项权限（No access）');
    await expect(result).toContainText('推不了改动 .github/workflows 的 bot 分支，这类 PR 开不出来');
    await expect(result).toContainText('Subscribe to events：勾选 Workflow run');
    await expect(result).toContainText('这是事件订阅，不是 Workflows 权限');
    await expect(result).toContainText('Review request');
    await expect(result).toContainText('Accept new permissions');
    await expect(result.getByRole('link', { name: '打开 App 的 Permissions & events' })).toHaveAttribute('href', report.app.settings_url);
    await expect(result).toContainText('回到控制台点「重新检查」');
    await page.goto(f.h.admin + '/#/settings/installations/github.com/123/77');
    await expect(panel(page).locator('table.rule-table')).toHaveCount(2);
    for (const word of ['项目接入详情', '状态', '重新同步', '最近安装事件']) await expect(panel(page)).toContainText(word);
    await expect(panel(page).getByRole('button', { name: '检查权限和事件订阅', exact: true })).toBeVisible();
    expect(await panel(page).innerText()).not.toContain('settings.installations.');
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

test('English 界面：安装详情读取与重新同步失败在浏览器中保持纯英文且不溢出', async ({ page }) => {
  const f = await identityFixture(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    let failSync = true;
    await page.route('**/api/installations/archive/github.com/123/77**', route => {
      const path = new URL(route.request().url()).pathname;
      const send = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      if (route.request().method() === 'POST' && failSync) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"internal"}' });
      }
      if (path.endsWith('/repositories')) return send({ repositories: [] });
      if (path.endsWith('/events')) return send({ events: [] });
      return send({ installation: detail });
    });
    await page.addInitScript(() => localStorage.setItem('launchpad.locale', 'en'));
    await page.goto(f.h.admin + '/#/settings/installations/github.com/123/77');
    await page.fill('input[name=username]', 'administrator');
    await page.fill('input[name=password]', f.password);
    await page.click('#access-submit');
    await expect(page.locator('body.console-ready')).toHaveCount(1);
    const resync = panel(page).getByRole('button', { name: 'Re-sync' });
    await expect(resync).toBeEnabled();
    await resync.click();
    const syncErr = panel(page).locator('section.side-card').first().locator('p.view-error');
    await expect(syncErr).toContainText('Re-sync failed: the service answered 500 · internal');
    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height });
      await expect(syncErr).toBeVisible();
      expect(cjkWords(await syncErr.innerText()), `Chinese leaked in re-sync error at ${width}px`).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `overflow at ${width}px`).toBe(true);
    }
    // Aborted detail read exercises the real browser network TypeError path end-to-end.
    failSync = false;
    await page.unroute('**/api/installations/archive/github.com/123/77**');
    await page.route('**/api/installations/archive/github.com/123/77', route => route.abort('connectionrefused'));
    await page.reload();
    const readErr = panel(page).locator('section.side-card').first().locator('p.muted');
    await expect(readErr).toContainText('Cannot read this installation: the network request failed, try again shortly');
    expect(cjkWords(await readErr.innerText())).toEqual([]);
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

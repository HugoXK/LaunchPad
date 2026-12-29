import { test, expect } from '@playwright/test';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { useSetupSession } from '../helpers/setup-session.mjs';

const risk = (id, required_approvals) => ({ id, name: id[0].toUpperCase() + id.slice(1), description: `A ${id} change.`, required_approvals });
const diff = (id, before, after) => ({ added: [], removed: [], changed: [{ id, fields: { required_approvals: { before, after } } }], unchanged: 2 });
const replay = {
  complete: true, sample: { recent: 12, reverted_added: 1, total: 13 },
  before: { zeros: 3, ones: 8, twos: 2 }, after: { zeros: 3, ones: 6, twos: 4 },
  reverted: { total: 1, still_blocked: 1, unblocked_pr_numbers: [] }, classifier_errors: { before: 1, after: 0 }, duration_ms: 1840,
};
// A proposal id is 48 hex characters (the console API's route only accepts that shape).
const REJECTED = '1'.repeat(48), PENDING = '2'.repeat(48);

// A project administrator reads the repository's approval policy change proposals, checks the difference and the replay
// of a pending one, and applies it; the page is where a drafted proposal is confirmed, never where one is created.
test('project administrators review a pending approval policy proposal and apply it from the console', async ({ page }) => {
  test.setTimeout(60000);
  const h = await harness(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    const { admin } = await setup(h);
    await repository(admin, (await account(admin)).id, '101');
    const actor = (await admin('/api/users')).value.users.find(user => user.username === 'administrator');
    const now = Date.now(), at = offset => new Date(now + offset).toISOString();
    // The proposals table lives in PostgreSQL only (it has no SQLite copy), so the rows are written there directly.
    const insert = (number, id, candidate, instruction, difference, state, decidedBy, createdAt, decidedAt) => h.store.pg.sql.unsafe(
      `INSERT INTO approval_policy_change_proposals
        (repository_id, proposal_number, id, base_revision, candidate_risk_types, instruction_text, diff, replay_report,
         state, source, requested_by, decided_by, created_at, expires_at, decided_at)
        VALUES ('101', $1, $2, 0, $3::jsonb, $4, $5::jsonb, $6::jsonb, $7, 'console_assistant', $8, $9, $10, $11, $12)`,
      [number, id, JSON.stringify(candidate), instruction, JSON.stringify(difference), JSON.stringify(replay), state,
        actor.id, decidedBy, createdAt, at(86400e3), decidedAt]);
    await insert(1, REJECTED, [risk('docs', 1)], '把文档类变更的审批人数降为零', diff('docs', 1, 0), 'rejected', actor.id, at(-3600e3), at(-1800e3));
    await insert(2, PENDING, [risk('docs', 1), risk('database', 2), risk('routine', 1)], '把数据库变更的审批人数提高到两人',
      diff('database', 1, 2), 'pending', null, at(-60e3), null);

    await useSetupSession(page, admin);
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(h.admin + '/#/projects/101/approval-policy');
    const root = page.locator('[data-testid=approval-policy]'), rows = root.locator('[data-testid=approval-policy-row]');
    await expect(root).toBeVisible();
    // The way to start a proposal is the management assistant; the page only offers the entry and the example.
    await expect(root.locator('[data-testid=approval-policy-intro]')).toContainText('管理助手');
    await expect(root.locator('[data-testid=approval-policy-start]')).toHaveAttribute('href', '#/projects/101/management');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toHaveAttribute('data-state', 'pending');
    await expect(rows.nth(0).locator('[data-testid=approval-policy-state]')).toHaveText('待确认');
    await expect(rows.nth(1)).toHaveAttribute('data-state', 'rejected');
    await expect(rows.nth(1).locator('[data-testid=approval-policy-state]')).toHaveText('已拒绝');
    await expect(rows.nth(0)).toContainText('把数据库变更的审批人数提高到两人');

    // The difference and the replay are what the decision rests on.
    await rows.nth(0).click();
    const detail = root.locator('[data-testid=approval-policy-detail]');
    await expect(detail).toContainText('提案 #2');
    await expect(detail.locator('[data-testid=approval-policy-instruction]')).toHaveText('把数据库变更的审批人数提高到两人');
    await expect(detail.locator('[data-testid=approval-policy-diff]')).toContainText('所需审批人数');
    await expect(detail.locator('[data-testid=approval-policy-diff]')).toContainText('database');
    await detail.locator('[data-testid=approval-policy-tab-replay]').click();
    await expect(detail.locator('[data-testid=approval-policy-replay]')).toContainText('13');

    // Applying asks for a confirmation, then the proposal is applied and the list says so.
    await detail.locator('[data-testid=approval-policy-apply]').click();
    const dialog = page.locator('.confirm-form');
    await expect(dialog.locator('#confirm-title')).toHaveText('应用提案 #2？');
    await dialog.locator('button[type=submit]').click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText('提案 #2 已应用。')).toBeVisible();
    await detail.locator('[data-testid=approval-policy-back]').click();
    await expect(rows.nth(0)).toHaveAttribute('data-state', 'applied');
    await expect(rows.nth(0).locator('[data-testid=approval-policy-state]')).toHaveText('已应用');
    await expect(detail).toHaveCount(0);
    const stored = await h.store.pg.sql`SELECT state, applied_revision, decided_by FROM approval_policy_change_proposals WHERE id=${PENDING}`;
    expect(stored).toEqual([{ state: 'applied', applied_revision: 1, decided_by: actor.id }]);
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

/** Whether anything on the page is wider than the window, which would make the whole page scroll sideways. */
const pageOverflowsSideways = page => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);

/** Proposals in the states the list shows, one of them with a type it adds, so that the page has long and short rows to lay out. */
async function seedProposals(h, actor, at) {
  const secrets = { id: 'secrets', name: '密钥泄露', description: '密钥、令牌或凭据进入仓库：新增的访问密钥、API 令牌与私钥文件。', positive_examples: ['新增的 AWS 访问密钥', '写进配置文件的 GitHub 个人访问令牌', '提交里的私钥文件'], required_approvals: 2, ai_approval_allowed: true, required_signals: ['lint', 'unit', 'e2e'] };
  const added = { added: ['secrets'], removed: ['typo'], unchanged: 3, changed: [{ id: 'build', fields: { required_approvals: { before: 1, after: 2 }, ai_approval_allowed: { before: true, after: false } } }] };
  const insert = (number, id, state, candidate, difference, report, decidedAt, category = null) => h.store.pg.sql.unsafe(
    `INSERT INTO approval_policy_change_proposals
      (repository_id, proposal_number, id, base_revision, candidate_risk_types, instruction_text, diff, replay_report,
       state, source, requested_by, created_at, expires_at, decided_at, failure_category)
      VALUES ('101', $1, $2, 0, $3::jsonb, $4, $5::jsonb, $6::jsonb, $7, 'console_assistant', $8, $9, $10, $11, $12)`,
    [number, id, JSON.stringify(candidate), '新增密钥泄露类型，并把构建类变更的审批人数提高到两人', JSON.stringify(difference), JSON.stringify(report), state,
      actor.id, at(-number * 3600e3), at(86400e3), decidedAt, category]);
  await insert(1, 'd'.repeat(48), 'pending', [secrets, risk('build', 1)], added, replay, null);
  await insert(2, 'e'.repeat(48), 'failed', [risk('docs', 1)], { added: [], removed: [], changed: [], unchanged: 5 }, null, at(-3600e3), 'draft_timeout');
  await insert(3, 'f'.repeat(48), 'expired', [risk('docs', 1)], { added: [], removed: [], changed: [{ id: 'docs', fields: { required_approvals: { before: 1, after: 2 } } }], unchanged: 5 }, replay, at(0));
}

/** The smallest width, in pixels, that each column of the difference keeps: the type, the field, the value before and the value after. */
const DIFFERENCE_COLUMN_MIN_WIDTHS = [96, 112, 72, 160];

/** Whether `inner` is drawn completely inside `outer`, to within half a pixel (as close as boxes get rounded). */
const inside = (outer, inner) => ['left', 'top'].every(side => inner[side] >= outer[side] - 0.5) && ['right', 'bottom'].every(side => inner[side] <= outer[side] + 0.5);

/**
 * Where the panel of the difference, its table, the rows and the cells are drawn, and which names of the first two
 * columns (the type and the field) are broken in the middle. The panel scrolls for the table, so the place the table
 * has to stay inside is as wide as the panel can scroll, which is wider than the panel shows on a phone.
 */
const differenceLayout = panel => panel.evaluate(node => {
  const box = element => { const { left, right, top, bottom, width } = element.getBoundingClientRect(); return { left, right, top, bottom, width }; };
  // A word broken in the middle is drawn on more than one line.
  const brokenWords = cell => [...cell.childNodes].filter(child => child.nodeType === 3).flatMap(text =>
    [...text.textContent.matchAll(/\S+/g)].filter(word => {
      const range = document.createRange();
      range.setStart(text, word.index); range.setEnd(text, word.index + word[0].length);
      return new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size > 1;
    }).map(word => word[0]));
  const shown = box(node), edge = shown.left + node.clientLeft, lastCells = () => [...node.querySelectorAll('th:last-child, td:last-child')].map(box);
  // Scrolled to its end, the panel has to show the last column in full; a panel that only lets the table spill out of it cannot.
  node.scrollLeft = node.scrollWidth;
  const lastColumn = lastCells();
  node.scrollLeft = 0;
  return {
    shown, scrolled: node.scrollWidth > node.clientWidth, overflowX: getComputedStyle(node).overflowX, lastColumn,
    area: { left: edge, right: edge + node.scrollWidth, top: shown.top, bottom: shown.bottom },
    table: box(node.querySelector('table')),
    columns: [...node.querySelectorAll('th')].map(box),
    rows: [...node.querySelectorAll('tr')].map(box),
    cells: [...node.querySelectorAll('th, td')].map(box),
    // Only the type and the field are names that must stay whole; a value can be a sentence, which wraps anywhere.
    names: [...node.querySelectorAll('th, td')].filter(cell => cell.cellIndex < 2).map(cell => ({ text: cell.textContent, brokenWords: brokenWords(cell) })),
  };
});

/**
 * The page not scrolling sideways is not enough: squeezed until every column is a few letters wide, the table still
 * fits, and so does a table that spills out of a panel which does not scroll. The table keeps the width of its columns
 * and stays inside the panel, the panel inside the window; the panel is what scrolls for the table, and scrolled to its
 * end it shows the last column. `scrolls` is whether the panel scrolls for the table at the width of the window.
 */
async function expectReadableDifference(page, width, scrolls) {
  const layout = await differenceLayout(page.locator('[data-testid=approval-policy-diff]'));
  expect(layout.shown.left, 'the panel of the difference starts inside the window').toBeGreaterThanOrEqual(0);
  expect(layout.shown.right, 'the panel of the difference ends inside the window').toBeLessThanOrEqual(width);
  expect(inside(layout.area, layout.table) && layout.rows.every(row => inside(layout.area, row)) && layout.cells.every(cell => inside(layout.area, cell)),
    'the table of the difference, its rows and its cells stay inside the panel of the difference').toBe(true);
  expect(layout.overflowX, 'the panel of the difference is the container that scrolls for its table').toBe('auto');
  expect(layout.lastColumn.every(cell => inside(layout.shown, cell)), 'scrolled to its end, the panel of the difference shows the last column in full').toBe(true);
  expect(layout.columns, 'the difference has its four columns').toHaveLength(DIFFERENCE_COLUMN_MIN_WIDTHS.length);
  layout.columns.forEach((column, index) => expect(column.width, `column ${index + 1} of the difference is at least ${DIFFERENCE_COLUMN_MIN_WIDTHS[index]}px wide`)
    .toBeGreaterThanOrEqual(DIFFERENCE_COLUMN_MIN_WIDTHS[index]));
  expect(layout.names.filter(name => name.brokenWords.length).map(name => name.text), 'no name in the difference is broken in the middle').toEqual([]);
  expect(layout.scrolled, 'the panel of the difference scrolls for its table only on a narrow window').toBe(scrolls);
}

/** The confirmation is drawn inside the window, and nothing is drawn over either of its two buttons. */
async function expectReachableConfirmation(page, width, height) {
  const dialog = page.locator('.confirm-form'), box = await dialog.boundingBox();
  expect(box.x, 'the confirmation starts inside the window').toBeGreaterThanOrEqual(0);
  expect(box.y, 'the confirmation starts inside the window').toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, 'the confirmation ends inside the window').toBeLessThanOrEqual(width);
  expect(box.y + box.height, 'the confirmation ends inside the window').toBeLessThanOrEqual(height);
  const buttons = dialog.locator('.confirm-actions button');
  await expect(buttons).toHaveCount(2);
  for (const button of await buttons.all()) {
    const reached = await button.evaluate(element => {
      const { x, y, width, height } = element.getBoundingClientRect(), hit = document.elementFromPoint(x + width / 2, y + height / 2);
      return hit === element || element.contains(hit);
    });
    expect(reached, `the button "${(await button.textContent()).trim()}" of the confirmation can be clicked`).toBe(true);
  }
}

// The page is read on a phone as well as on a desk. At both widths the list, the difference (a table with four
// columns, the widest thing the page shows) and the confirmation of an apply stay inside the window, and the columns
// of the difference keep room for a name. `scrolls` says whether the panel of the difference scrolls for its table at
// this width: a phone is narrower than the table, a desk is not.
for (const [width, height, scrolls] of [[390, 844, true], [1440, 960, false]]) {
  test(`the approval policy page fits a ${width}px wide window: list, difference and confirmation do not make it scroll sideways`, async ({ page }) => {
    test.setTimeout(60000);
    const h = await harness();
    try {
      const { admin } = await setup(h);
      await repository(admin, (await account(admin)).id, '101');
      const actor = (await admin('/api/users')).value.users.find(user => user.username === 'administrator');
      const now = Date.now(), at = offset => new Date(now + offset).toISOString();
      await seedProposals(h, actor, at);

      await useSetupSession(page, admin);
      await page.setViewportSize({ width, height });
      await page.goto(h.admin + '/#/projects/101/approval-policy');
      const root = page.locator('[data-testid=approval-policy]');
      await expect(root.locator('[data-testid=approval-policy-row]')).toHaveCount(3);
      expect(await pageOverflowsSideways(page)).toBe(false);
      await root.locator('[data-testid=approval-policy-row][data-state=pending]').click();
      const detail = root.locator('[data-testid=approval-policy-detail]');
      await expect(detail.locator('[data-testid=approval-policy-diff] table')).toBeVisible();
      expect(await pageOverflowsSideways(page)).toBe(false);
      await expectReadableDifference(page, width, scrolls);
      await detail.locator('[data-testid=approval-policy-apply]').click();
      await expect(page.locator('.confirm-form')).toBeVisible();
      expect(await pageOverflowsSideways(page)).toBe(false);
      await expectReachableConfirmation(page, width, height);
    } finally { await h.stop(); }
  });
}

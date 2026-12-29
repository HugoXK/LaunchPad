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

import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { managementFixture } from '../../fixtures/management-fixture.mjs';
import { switchConsoleProject } from '../helpers/console-scope-picker.mjs';

// #56: HTML documents in the console. What the server accepts, what the sanitizer keeps and refuses, what a message
// binds and what the model reads are covered by test/st/src/management/resources-html.test.mjs; this spec covers what
// a person sees and what the preview sandbox really does: a document previewed in a frame the console owns, sent with
// its message, and an assistant artifact of its own shown beside the answer.
const weeklyReport = '<!DOCTYPE html><html><head><title>交付周报</title></head><body>'
  + '<h1>交付周报</h1><table><tr><td>语音</td><td>已完成</td></tr><tr><td>文档</td><td>本页</td></tr></table>'
  + '<script>window.__pwned = 1</script></body></html>';

/** The frame of a document's preview, found by the URL of the sandboxed read the server rebuilt. */
const previewFrameOf = page => page.frames().find(frame => frame.url().endsWith('/html'));

test('a document is attached, previewed in a sandbox, and shown with its message after a reload', async ({ page }) => {
  test.setTimeout(90000);
  const f = await managementFixture(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  f.modelState.respond = (body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '文档读过了：语音已完成。' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  };
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(f.h.admin + '/#/management');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await switchConsoleProject(page, '101');
    const feed = page.getByRole('log', { name: '管理会话记录' });
    const message = page.getByLabel('管理消息', { exact: true }), send = page.getByRole('button', { name: '发送', exact: true });
    const attach = page.getByRole('button', { name: '添加附件', exact: true }), list = page.locator('.management-attachments');

    // A document a person picks is uploaded and previewed where it was added: the frame shows the report the sandbox
    // rebuilt, and the script the document carried never ran in it.
    const chooser = page.waitForEvent('filechooser');
    await attach.click();
    await (await chooser).setFiles([{ name: '周报.html', mimeType: 'text/html', buffer: Buffer.from(weeklyReport, 'utf8') }]);
    await expect(list.locator('.management-attachment[data-state=ready]')).toHaveCount(1);
    await expect(list.getByText('周报.html · ')).toBeVisible();
    const composerFrame = page.frameLocator('.management-attachments .management-attachment-html');
    await expect(composerFrame.getByRole('heading', { name: '交付周报' })).toBeVisible();
    await expect(composerFrame.getByRole('cell', { name: '已完成' })).toBeVisible();
    // The frame's URL is the server's sandboxed read of the document, and the script it carried never ran in it.
    expect(previewFrameOf(page)?.url()).toContain('/api/management/resources/');
    expect(await previewFrameOf(page)?.evaluate(() => window.__pwned)).toBeUndefined();

    // Sending takes the document with the message: the turn shows its own preview and its download, and the words the
    // model answered with.
    await message.fill('读一下这份周报'); await send.click();
    const sent = feed.locator('.management-turn-attachment-html');
    await expect(sent.locator('.management-attachment-name')).toHaveText('周报.html');
    await expect(sent.getByRole('link', { name: '下载 周报.html', exact: true })).toBeVisible();
    const turnFrame = sent.locator('.management-attachment-html').contentFrame();
    await expect(turnFrame.getByRole('heading', { name: '交付周报' })).toBeVisible();
    await expect(feed).toContainText('文档读过了：语音已完成。');
    await expect(list).toBeHidden();
    // The turn reads the person's message first and the assistant's answer after it: the article's own child order
    // is the order a person reads them in, whichever order the code rebuilt them.
    const turn = feed.locator('.management-turn').last();
    await expect(turn.locator('.management-user')).toBeVisible();
    expect(await turn.evaluate(article => {
      const user = article.querySelector('.management-user'), assistant = article.querySelector('.management-assistant');
      return !!(user && assistant && user.compareDocumentPosition(assistant) & Node.DOCUMENT_POSITION_FOLLOWING);
    })).toBe(true);

    // After a reload the same message still shows its document, and its script is still only text.
    await page.reload();
    await expect(page.locator('.management-scope-name')).toHaveAttribute('data-scope', 'project:101');
    await switchConsoleProject(page, '101');
    const kept = feed.locator('.management-turn-attachment-html');
    await expect(kept.locator('.management-attachment-name')).toHaveText('周报.html');
    await expect(kept.locator('.management-attachment-html').contentFrame().getByRole('heading', { name: '交付周报' })).toBeVisible();
    expect(await previewFrameOf(page)?.evaluate(() => window.__pwned)).toBeUndefined();
    expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});

test('an assistant artifact is shown with the turn that wrote it, previewed in the same sandbox', async ({ page }) => {
  test.setTimeout(90000);
  const f = await managementFixture(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  f.modelState.respond = (body, res) => {
    const context = JSON.parse(body.messages[1].content);
    if (String(context.request).includes('状态报告') && !body.messages.some(m => m.tool_calls?.length)) {
      const artifact = { html: '<h1>状态报告</h1><p>一切正常。</p><script>window.__pwned = 1</script>', filename: 'status.html' };
      const answer = {
        choices: [{
          message: {
            role: 'assistant', content: null,
            tool_calls: [{
              id: 'call-0', type: 'function',
              function: { name: 'create_html_artifact', arguments: JSON.stringify(artifact) },
            }],
          },
        }],
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '状态报告已生成，见文档。' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  };
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(f.h.admin + '/#/management');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await switchConsoleProject(page, '101');
    const feed = page.getByRole('log', { name: '管理会话记录' });

    await page.getByLabel('管理消息', { exact: true }).fill('生成一份状态报告');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    // The artifact says who wrote it and what it is, previews through the same sandbox, and downloads as a file.
    const artifact = feed.locator('.management-turn-attachment-html');
    await expect(artifact.locator('.management-attachment-name')).toHaveText('助手生成的文档 · status.html');
    await expect(artifact.getByRole('link', { name: '下载 status.html', exact: true })).toBeVisible();
    const frame = artifact.locator('.management-attachment-html').contentFrame();
    await expect(frame.getByRole('heading', { name: '状态报告' })).toBeVisible();
    await expect(frame.getByText('一切正常。')).toBeVisible();
    await expect(feed).toContainText('状态报告已生成，见文档。');
    expect(await previewFrameOf(page)?.evaluate(() => window.__pwned)).toBeUndefined();
    expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});

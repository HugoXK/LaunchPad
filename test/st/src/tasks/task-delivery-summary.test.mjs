// ST for #49 S5: GET /api/tasks/:id/delivery-summary derives the read-only trust-delivery summary from existing task
// records (contract, milestones, instructions, verification, task result and the latest review delivery of its PR) with
// project visibility scoping and a strict whitelist (no model reasoning, raw tool output or credentials).
import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { queries } from '../../../../dist/app/queries.js';

test('delivery-summary endpoint derives trust fields from existing records and enforces visibility', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  const sql = h.store.pg.sql;
  const secret = 'SECRET_S5_ST_VALUE_12345';
  const reviewDelivery = {
    target: { type: 'pr', number: 42 },
    walkthrough: { layers: [{ title: '只读摘要', summary: '新增接口与控制台区块', files: ['src/tasks/delivery-summary.ts'] }], impact: '只增加读取路径。' },
    compliance: [{ issue_number: 49, requirements: [{ requirement: '控制台展示', status: 'covered', evidence: 'task-delivery-summary' }, { requirement: '文档', status: 'missing' }] }],
  };
  await sql`INSERT INTO tasks(id,repository_id,kind,status,summary,phase,input,object_number,created_at,updated_at,result)
    VALUES('t-49-s5','101','task.request','completed','实现交付信任摘要','done',${JSON.stringify({ target: { type: 'issue', number: 49 } })}::text::jsonb,49,'2026-12-19T06:30:00Z','2026-12-19T06:58:00Z',
      ${JSON.stringify({ summary: '已实现', pr_number: 42, pr_url: 'https://github.com/o/r/pull/42', unknowns: ['未做移动端截图', '未验证旧浏览器'] })}::text::jsonb)`;
  await sql`INSERT INTO task_records(task_id,contract) VALUES('t-49-s5', ${JSON.stringify({
    goal: '提供只读交付信任摘要', criteria: ['控制台展示', '总结评论追加'], constraints: ['不新增迁移', '只读不写库'],
  })}::text::jsonb)`;
  await sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,created_at,updated_at)
    VALUES('t-49-s5','101',49,'zh',${JSON.stringify({
    start: { goal: '提供只读交付信任摘要' },
    plan: { at: '2026-12-19T06:35:00Z', conclusion: '先做只读聚合', changes: ['src/tasks/delivery-summary.ts'], acceptance: ['npm test'] },
    completed: { at: '2026-12-19T06:55:00Z', changes: ['完成接口与控制台'], tests: ['npm run check', 'node --test task-delivery-summary'] },
  })}::text,'2026-12-19T06:30:00Z','2026-12-19T06:58:00Z')`;
  await sql`INSERT INTO task_history(task_id,type,data,created_at,actor)
    VALUES('t-49-s5','supplemental_instruction',${JSON.stringify({ instruction: '把摘要追加到既有总结评论，不要替换 PR 描述', actor: 'u-1' })},'2026-12-19T06:40:00Z','user:u-1')`;
  await sql`INSERT INTO task_history(task_id,type,data,created_at,actor)
    VALUES('t-49-s5','tool_started',${JSON.stringify({ call_id: 'r1', name: 'run_command', arguments: { command: `npm test --token ${secret}`, output: 'PRIVATE_RAW_OUTPUT' } })},'2026-12-19T06:45:00Z','agent')`;
  await sql`INSERT INTO task_history(task_id,type,data,created_at,actor)
    VALUES('t-49-s5','tool_observation',${JSON.stringify({ call_id: 'r1', name: 'run_command', observation: { exit_code: 0, output: `PRIVATE_RAW_OUTPUT ${secret}` } })},'2026-12-19T06:45:20Z','tool')`;
  await sql`INSERT INTO task_logs(id,task_id,repository_id,content,created_at)
    VALUES('log-model-s5','t-49-s5','101',${JSON.stringify({ type: 'model', content: 'PRIVATE_MODEL_THOUGHT' })},'2026-12-19T06:31:00Z')`;
  // The latest review task of PR #42 carries the #44 walkthrough/compliance structures.
  await sql`INSERT INTO tasks(id,repository_id,kind,status,summary,phase,input,object_number,created_at,updated_at,result)
    VALUES('t-review-42','101','task.request','succeeded','检视 PR #42','done',${JSON.stringify({ target: { type: 'pr', number: 42 } })}::text::jsonb,42,'2026-12-19T06:56:00Z','2026-12-19T06:57:00Z',
      ${JSON.stringify({ summary: '检视完成', delivery: 'review', review_delivery: reviewDelivery })}::text::jsonb)`;

  const res = await admin('/api/tasks/t-49-s5/delivery-summary');
  assert.equal(res.status, 200);
  const s = res.value;
  assert.deepEqual(Object.keys(s).sort(), ['compliance', 'delivery_summary', 'generated_at', 'target', 'task_id', 'walkthrough']);
  assert.equal(s.task_id, 't-49-s5');
  assert.deepEqual(s.target, { type: 'pr', number: 42, url: 'https://github.com/o/r/pull/42' });
  assert.deepEqual(Object.keys(s.delivery_summary).sort(), ['intent', 'milestones', 'risks_and_assumptions', 'verification']);
  assert.deepEqual(s.delivery_summary.intent, { goal: '提供只读交付信任摘要', criteria: ['控制台展示', '总结评论追加'] });
  assert.deepEqual(s.walkthrough, reviewDelivery.walkthrough);
  assert.deepEqual(s.compliance, reviewDelivery.compliance);
  assert.deepEqual(Object.keys(s.walkthrough).sort(), ['impact', 'layers']);
  assert.deepEqual(Object.keys(s.walkthrough.layers[0]).sort(), ['files', 'summary', 'title']);
  assert.deepEqual(s.delivery_summary.milestones.map(item => item.key), ['start', 'plan', 'steering', 'completed']);
  assert.deepEqual(s.delivery_summary.milestones[2], { key: 'steering', at: '2026-12-19T06:40:00.000Z', summary: '把摘要追加到既有总结评论，不要替换 PR 描述', actor: 'u-1' });
  assert.equal(s.delivery_summary.verification.total, 1);
  assert.equal(s.delivery_summary.verification.passed, 1);
  assert.equal(s.delivery_summary.verification.commands[0].state, 'passed');
  assert.match(s.delivery_summary.verification.commands[0].command, /\[REDACTED\]/);
  assert.deepEqual(s.delivery_summary.verification.reported_tests, ['npm run check', 'node --test task-delivery-summary']);
  assert.deepEqual(s.delivery_summary.risks_and_assumptions, ['未做移动端截图', '未验证旧浏览器', '不新增迁移', '只读不写库']);
  const text = JSON.stringify(s);
  for (const leak of [secret, 'PRIVATE_RAW_OUTPUT', 'PRIVATE_MODEL_THOUGHT']) assert.ok(!text.includes(leak), `leaked ${leak}`);

  const visible = await queries(h.store, { id: 'viewer', role: 'project_admin', repositories: ['101'] }, new URL('http://local/api/tasks/t-49-s5/delivery-summary'));
  assert.equal(visible.task_id, 't-49-s5');
  await assert.rejects(() => queries(h.store, { id: 'other', role: 'project_admin', repositories: ['202'] }, new URL('http://local/api/tasks/t-49-s5/delivery-summary')),
    error => error.status === 404 && error.code === 'task_not_found');
  await assert.rejects(() => queries(h.store, { id: 'viewer', role: 'project_admin', repositories: ['101'] }, new URL('http://local/api/tasks/missing/delivery-summary')),
    error => error.status === 404 && error.code === 'task_not_found');
});

test('non-PR results expose the same structure without review fields', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  const sql = h.store.pg.sql;
  await sql`INSERT INTO tasks(id,repository_id,kind,status,summary,phase,input,object_number,created_at,updated_at,result)
    VALUES('t-report-s5','101','task.request','completed','回答问题','done',${JSON.stringify({ target: { type: 'issue', number: 50 } })}::text::jsonb,50,'2026-12-19T06:30:00Z','2026-12-19T06:40:00Z',
      ${JSON.stringify({ summary: '答案在正文', unknowns: ['样本有限'] })}::text::jsonb)`;
  await sql`INSERT INTO task_records(task_id,contract) VALUES('t-report-s5', ${JSON.stringify({ goal: '回答问题', criteria: ['给出结论'] })}::text::jsonb)`;
  const res = await admin('/api/tasks/t-report-s5/delivery-summary');
  assert.equal(res.status, 200);
  const s = res.value;
  assert.deepEqual(s.target, { type: 'issue', number: 50, url: null });
  assert.equal(s.walkthrough, null);
  assert.deepEqual(s.compliance, []);
  assert.deepEqual(s.delivery_summary.intent, { goal: '回答问题', criteria: ['给出结论'] });
  assert.deepEqual(s.delivery_summary.risks_and_assumptions, ['样本有限']);
  assert.deepEqual(s.delivery_summary.milestones, []);
  assert.deepEqual(s.delivery_summary.verification, { total: 0, passed: 0, failed: 0, running: 0, commands: [], reported_tests: [] });
});

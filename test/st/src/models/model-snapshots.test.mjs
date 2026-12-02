import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
import { requestModel } from '../../../../dist/agent/gateway.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { openModel } from '../../../../dist/agent/model.js';

const NOW = '2026-01-01T00:00:00.000Z';

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'model-snapshots-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'control.sqlite');
}

function seeded(t) {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  store.run("INSERT INTO accounts(id,name,type,credentials,created_at) VALUES(?,?,?,'{}',?)", 'acct-1', 'acct', 'github_app', NOW);
  store.run('INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', 'repo-1', 'owner/repo-1', 'owner-1', 'acct-1');
  store.run(
    'INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,?,?,?,?,?,?)',
    'model-1', 'repo-1', 'https://model.invalid/v1', 'fixture', store.secrets.seal({ value: 'fixture-key' }, 'model:model-1'), 1, NOW,
  );
  const model = openModel(store, store.get('SELECT * FROM models WHERE id=?', 'model-1'));
  const task = { id: null, repository_id: 'repo-1', kind: 'eval.author', role_id: 'reviewer', active_role: 'reviewer' };
  return { store, model, task };
}

async function complete(t, options) {
  const { store, model, task } = seeded(t);
  t.mock.method(globalThis, 'fetch', async () => new Response(
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: '{\"ok\":true}' } }] }) + '\n\n' +
    'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 2 } }) + '\n\n' +
    'data: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } },
  ));
  const { request_log_id } = await requestModel({
    store,
    task,
    model,
    redactor: new Redactor(),
    body: { messages: [{ role: 'user', content: 'rewrite the skill' }] },
    requestId: 'author-request-1',
    persistSnapshots: options.persistSnapshots,
  });
  return { store, row: store.get('SELECT * FROM model_requests WHERE id=?', request_log_id) };
}

test('authoring requests keep prompts and completions out of the ledger', async t => {
  const { row } = await complete(t, { persistSnapshots: false });
  assert.equal(row.request_snapshot, null);
  assert.equal(row.response_snapshot, null);
  assert.equal(row.request_ref, null);
  assert.equal(row.response_ref, null);
  // Usage is still billed even though the content is not retained.
  assert.equal(Number(row.output_tokens), 2);
});

test('other model calls still persist their snapshots by default', async t => {
  const { row } = await complete(t, {});
  assert.ok(row.request_snapshot);
  assert.ok(row.response_snapshot);
});

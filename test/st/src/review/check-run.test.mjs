// #133: launchpad/code-review Check Run creation is idempotent per commit and reuses the installation checks permission.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { GitHub } from '../../../../dist/github/client.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { postCodeReviewCheckRun } from '../../../../dist/review/check-run.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

async function fixture(t) {
  const state = { runs: [], requests: [], next: 100 };
  const repo = '/repos/fixture/project-101';
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url, 'http://fixture'), path = url.pathname;
    state.requests.push(`${req.method} ${path}${url.search}`);
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (path === '/user') return send({ id: 999, login: 'fixture-bot' });
    if (path === '/repositories/101') return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' });
    const list = /^\/repos\/fixture\/project-101\/commits\/([a-f0-9]{40})\/check-runs$/.exec(path);
    if (list && req.method === 'GET') {
      const name = url.searchParams.get('check_name');
      const runs = state.runs.filter(r => r.head_sha === list[1] && (!name || r.name === name));
      return send({ total_count: runs.length, check_runs: runs });
    }
    if (path === repo + '/check-runs' && req.method === 'POST') {
      if (state.runs.some(r => r.external_id === body.external_id)) return send({ message: 'Check run already exists' }, 422);
      const run = { id: state.next++, ...body };
      state.runs.push(run);
      return send(run, 201);
    }
    const one = /^\/repos\/fixture\/project-101\/check-runs\/(\d+)$/.exec(path);
    if (one && req.method === 'PATCH') {
      const run = state.runs.find(r => String(r.id) === one[1]);
      if (!run) return send({ message: 'Not Found' }, 404);
      Object.assign(run, body);
      return send(run);
    }
    if (path === '/installation/token' && req.method === 'DELETE') { res.writeHead(204); return res.end(); }
    return send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));
  const h = await harness(t), { admin } = await setup(h), a = await account(admin, { token: 'fixture-token' });
  await repository(admin, a.id, '101');
  const github = new GitHub(h.store, copyGet(h.store, "SELECT * FROM repositories WHERE id='101'"), new Redactor(), async () => {}, 'http://127.0.0.1:' + server.address().port);
  await github.connect(false, undefined, { contents: 'read' });
  return { state, github };
}

test('code-review check run is created once per commit and updated on re-review', async t => {
  const f = await fixture(t);
  const head = 'b'.repeat(40);
  const scanPass = { status: 'pass', findings: [], truncated: false, changed_files: 2, scanned_files: 2 };
  const first = await postCodeReviewCheckRun(f.github, { headSha: head, source: 'review', totalFindings: 1, actionableFindings: 1, scan: scanPass });
  assert.equal(first.updated, false);
  assert.equal(first.conclusion, 'action_required');
  assert.equal(f.state.runs.length, 1);
  assert.equal(f.state.runs[0].name, 'launchpad/code-review');
  assert.equal(f.state.runs[0].head_sha, head);
  assert.equal(f.state.runs[0].external_id, 'launchpad/code-review:' + head);
  assert.equal(f.state.runs[0].status, 'completed');
  assert.ok(f.state.requests.some(r => r.startsWith('GET ') && r.includes('check_name=launchpad%2Fcode-review')));
  const second = await postCodeReviewCheckRun(f.github, { headSha: head, source: 'review', totalFindings: 0, actionableFindings: 0, scan: scanPass });
  assert.equal(second.updated, true);
  assert.equal(second.conclusion, 'success');
  assert.equal(f.state.runs.length, 1, 're-review of the same commit updates the existing run');
  assert.equal(f.state.runs[0].id, first.id);
  assert.equal(f.state.runs[0].conclusion, 'success');
  assert.ok(f.state.requests.some(r => r === `PATCH /repos/fixture/project-101/check-runs/${first.id}`));
  // A different head gets its own green run for the Bot PR's internal QA pass.
  const other = await postCodeReviewCheckRun(f.github, { headSha: 'c'.repeat(40), source: 'bot', qaOutcome: 'pass' });
  assert.equal(other.conclusion, 'success');
  assert.equal(other.updated, false);
  assert.equal(f.state.runs.length, 2);
  assert.match(f.state.runs[1].output.summary, /QA/);
});

test('installations without checks:write skip the check run without failing the caller', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin, { token: 'fixture-token' });
  await repository(admin, a.id, '101');
  const github = new GitHub(h.store, copyGet(h.store, "SELECT * FROM repositories WHERE id='101'"), new Redactor(), async () => {}, 'http://127.0.0.1:1');
  github.installationPermissions = { contents: 'read', issues: 'write', pull_requests: 'write', metadata: 'read' };
  const result = await postCodeReviewCheckRun(github, { headSha: 'd'.repeat(40), source: 'bot', qaOutcome: 'pass' });
  assert.equal(result.skipped, 'checks_permission_missing');
  assert.equal(result.conclusion, 'success');
});

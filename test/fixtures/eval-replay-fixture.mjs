// Shared fixture for PR-diff replay evaluation tests: one repository with a bot GitHub account
// pointing at a loopback mock GitHub API, one visible model on the eval loopback upstream, and an
// eval API caller wired the same way src/server.ts dispatches it (including the GitHub API URL).
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureStore } from './database-fixture.mjs';
import { seed } from './store.mjs';
import { evalUpstream } from './eval-upstream-fixture.mjs';
import { evalApi } from '../../dist/eval/api.js';
import { HttpError } from '../../dist/core/security.js';

export const superAdmin = { id: 'admin', role: 'super_admin', repositories: [] };
export const projectAdmin = { id: 'pm-1', role: 'project_admin', repositories: ['repo-1'] };
export const headShaFor = pr => pr.toString(16).padStart(40, '0');

export async function evalReplayFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eval-replay-'));
  const databasePath = join(directory, 'control.sqlite');
  const key = randomBytes(32);
  const store = await fixtureStore(databasePath, key);
  t.after(async () => { await store.closeAsync(); rmSync(directory, { recursive: true, force: true }); });

  const now = new Date().toISOString();
  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES(?,?,?,?,?)",
    'acct-1', 'acct', 'bot_account', store.secrets.seal({ token: 'fixture-github-token' }, 'account:acct-1'), now);
  await seed(store, 'INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)',
    'repo-1', 'acme/core', 'owner-1', 'acct-1');
  const upstream = await evalUpstream(t);
  await seed(store, 'INSERT INTO models(id,repository_id,api_url,model_name,api_key,version,updated_at) VALUES(?,?,?,?,?,?,?)',
    'model-1', 'repo-1', upstream.url, 'fixture-model', store.secrets.seal({ value: 'sk-fixture-secret' }, 'model:model-1'), 1, now);
  await seed(store, 'INSERT INTO model_pricing(model_id,currency,input_per_million,output_per_million,cache_per_million) VALUES(?,?,?,?,?)',
    'model-1', 'USD', 3, 12, 1.5);
  await seed(store, 'INSERT INTO policies(repository_id,model_id,review_enabled,development_enabled) VALUES(?,?,0,1)', 'repo-1', 'model-1');

  const state = {
    requests: [],
    pulls: new Map(),
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture');
    state.requests.push({ method: req.method, path: url.pathname, query: url.search });
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.method === 'GET' && url.pathname === '/repositories/repo-1') {
      return send({ id: 'repo-1', owner: { id: 'owner-1' }, full_name: 'acme/core', default_branch: 'main' });
    }
    const pull = /^\/repos\/acme\/core\/pulls\/(\d+)$/.exec(url.pathname);
    if (req.method === 'GET' && pull) {
      const config = state.pulls.get(Number(pull[1]));
      if (!config || config.notFound) return send({ message: 'Not Found' }, 404);
      return send({ number: Number(pull[1]), title: config.title ?? `PR #${pull[1]}`, head: { sha: config.headSha }, base: { ref: 'main' } });
    }
    const files = /^\/repos\/acme\/core\/pulls\/(\d+)\/files$/.exec(url.pathname);
    if (req.method === 'GET' && files) {
      const config = state.pulls.get(Number(files[1]));
      if (!config || config.notFound) return send({ message: 'Not Found' }, 404);
      const all = config.files ?? [];
      const page = Number(url.searchParams.get('page') ?? '1');
      const perPage = Number(url.searchParams.get('per_page') ?? '100');
      return send(all.slice((page - 1) * perPage, page * perPage));
    }
    send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const githubUrl = 'http://127.0.0.1:' + server.address().port;

  const call = (actor) => async (method, path, input = {}) =>
    evalApi(store, actor, method, new URL('http://control-plane.test' + path), input, { githubUrl });
  return {
    store, upstream, github: { state, url: githubUrl },
    databasePath, key, repositoryId: 'repo-1',
    callApi: call(superAdmin), callAdminApi: call(projectAdmin),
  };
}

export async function expectHttpError(fx, method, path, input = {}, actor = 'super') {
  const call = actor === 'super' ? fx.callApi : fx.callAdminApi;
  try {
    await call(method, path, input);
  } catch (error) {
    if (!(error instanceof HttpError)) throw new Error(`${method} ${path} threw ${error?.constructor?.name} instead of HttpError: ${error?.message}`);
    return error;
  }
  throw new Error(`${method} ${path} was expected to be rejected but succeeded`);
}

export const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

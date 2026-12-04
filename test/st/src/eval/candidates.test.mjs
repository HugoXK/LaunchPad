import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
import { createEvalSet, createEvalTask } from '../../../../dist/eval/service.js';
import {
  createEvalCandidate,
  getEvalCandidate,
  listEvalCandidates,
} from '../../../../dist/eval/candidates.js';
import { evalScope, parseScopeChanges, sidecarGuard } from '../../../../dist/eval/scope.js';

function workdir(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eval-candidates-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function database(t) {
  return join(workdir(t), 'control.sqlite');
}

function seedRepository(store, id = 'repo-1') {
  store.run("INSERT INTO accounts(id,name,type,credentials,created_at) VALUES(?,?,?,'{}',?)", 'acct-1', 'acct', 'github_app', new Date().toISOString());
  store.run('INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', id, 'owner/' + id, 'owner-1', 'acct-1');
  return id;
}

function seedBank(store) {
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'RSI bank' }, 'admin');
  createEvalTask(store, set.id, {
    split: 'validation',
    title: 'Task 0',
    prompt: 'Fix failure 0',
    expected: { files: { 'src/a.ts': 'ok' } },
    allowed_paths: ['src/**'],
    verify: [{ name: 'unit', command: 'npm test', timeout: 60 }],
  }, 'admin');
  return { repositoryId, set };
}

const SCOPE = { editable: ['AGENTS.md', 'skills/**'], no_access: ['.git/**'] };
const changes = () => [{ path: 'skills/triage/SKILL.md', change: 'modified' }];

test('an all-editable diff is validated and stores the frozen Scope and diff', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set, repositoryId } = seedBank(store);
  let asked = null;
  const guard = async request => {
    asked = request;
    return { ok: true, violations: [] };
  };

  const candidate = await createEvalCandidate(store, {
    set_id: set.id,
    parent_version: 0,
    scope: SCOPE,
    changes: changes(),
    rationale: 'tighten triage',
  }, 'admin', { guard });

  assert.equal(candidate.status, 'validated');
  assert.deepEqual(candidate.changes, changes());
  assert.deepEqual(candidate.scope, { editable: ['AGENTS.md', 'skills/**'], readonly: [], no_access: ['.git/**'] });
  // The guard is asked about exactly the candidate diff, never about the whole bundle.
  assert.deepEqual(asked, { scope: candidate.scope, changes: changes() });
  assert.equal(getEvalCandidate(store, candidate.id).status, 'validated');
});

test('a violation report rejects the candidate and keeps the deciding rule', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set } = seedBank(store);

  const candidate = await createEvalCandidate(store, {
    set_id: set.id,
    parent_version: 0,
    scope: SCOPE,
    changes: [{ path: 'src/main.ts', change: 'modified' }],
  }, 'admin', {
    guard: async () => ({
      ok: false,
      violations: [{ path: 'src/main.ts', change: 'modified', access: 'hidden', rule: null }],
    }),
  });

  assert.equal(candidate.status, 'rejected');
  assert.deepEqual(candidate.violations, [
    { path: 'src/main.ts', change: 'modified', access: 'hidden', rule: null },
  ]);
});

test('an empty diff is no_change and never asks the sidecar', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set } = seedBank(store);

  const candidate = await createEvalCandidate(store, {
    set_id: set.id,
    parent_version: 0,
    scope: SCOPE,
    changes: [],
  }, 'admin', { guard: async () => { throw new Error('must not run'); } });

  assert.equal(candidate.status, 'no_change');
  assert.deepEqual(candidate.violations, []);
});

test('a broken guard fails the request instead of admitting the change', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set } = seedBank(store);

  await assert.rejects(
    createEvalCandidate(store, { set_id: set.id, scope: SCOPE, changes: changes() }, 'admin', {
      guard: async () => { throw new Error('sidecar down'); },
    }),
    /eval_scope_unavailable/,
  );
  assert.equal(listEvalCandidates(store, { setId: set.id }).total, 0);
});

test('a malformed guard verdict is refused as a gateway error', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set } = seedBank(store);

  await assert.rejects(
    createEvalCandidate(store, { set_id: set.id, scope: SCOPE, changes: changes() }, 'admin', {
      guard: async () => ({ ok: true, violations: [{ path: 'skills/triage/SKILL.md', change: 'modified' }] }),
    }),
    /eval_scope_invalid/,
  );
});

test('paths must be canonical so traversal cannot hide behind an editable rule', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set } = seedBank(store);

  for (const path of ['../src/main.ts', '/etc/passwd', 'skills/../src/main.ts', './AGENTS.md']) {
    await assert.rejects(
      createEvalCandidate(store, {
        set_id: set.id,
        scope: SCOPE,
        changes: [{ path, change: 'modified' }],
      }, 'admin'),
      /eval_invalid_changes/,
    );
  }
});

test('Scope rules follow the kernel grammar instead of a local glob dialect', () => {
  // `**` must be a whole segment; a partial one is a kernel configuration error.
  assert.throws(() => evalScope({ editable: ['skills/a**/x'] }), /eval_invalid_scope/);
  assert.throws(() => evalScope({ editable: ['skills/../x'] }), /eval_invalid_scope/);
  assert.throws(() => evalScope({ editable: ['/etc/passwd'] }), /eval_invalid_scope/);
  // The same rule in two priorities is ambiguous, so it is refused rather than silently ordered.
  assert.throws(() => evalScope({ editable: ['AGENTS.md'], no_access: ['AGENTS.md'] }), /eval_invalid_scope/);
  assert.throws(() => evalScope({ editable: [] }), /eval_invalid_scope/);
  // `*` and `?` are literals and `**` may appear in the middle, exactly like ScopeGuard.
  assert.deepEqual(
    evalScope({ editable: ['skills/*/SKILL.md', 'skills/**/deep', 'docs/?.md'] }).editable,
    ['skills/*/SKILL.md', 'skills/**/deep', 'docs/?.md'],
  );
  assert.deepEqual(
    evalScope({ editable: ['skills/**'] }),
    { editable: ['skills/**'], readonly: [], no_access: ['components.yaml', '.git/**', 'node_modules/**'] },
  );
});

test('candidate versions must board the next version and reject duplicates', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set } = seedBank(store);

  await assert.rejects(
    createEvalCandidate(store, { set_id: set.id, parent_version: 0, candidate_version: 2, changes: [] }, 'admin'),
    /eval_invalid_candidate_version/,
  );
  await assert.rejects(
    createEvalCandidate(store, { set_id: set.id, scope: { editable: ['skills/**'], extra: [] }, changes: [] }, 'admin'),
    /eval_invalid_scope/,
  );
});

test('lists candidates by set and status with a stable page', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const { set } = seedBank(store);
  const guard = async request => ({
    ok: request.changes.every(row => row.path.startsWith('skills/')),
    violations: request.changes.filter(row => !row.path.startsWith('skills/')).map(row => ({
      path: row.path, change: row.change, access: 'hidden', rule: null,
    })),
  });

  await createEvalCandidate(store, { set_id: set.id, parent_version: 0, scope: SCOPE, changes: changes() }, 'admin', { guard });
  await createEvalCandidate(store, { set_id: set.id, parent_version: 0, scope: SCOPE, changes: [{ path: 'src/a.ts', change: 'modified' }] }, 'admin', { guard });

  const validated = listEvalCandidates(store, { setId: set.id, status: 'validated' });
  assert.equal(validated.total, 1);
  assert.equal(validated.candidates[0].status, 'validated');
  const all = listEvalCandidates(store, { setId: set.id });
  assert.equal(all.total, 2);
  assert.equal(all.next_offset, null);
});

test('the default sidecar guard fails closed when no interpreter is available', async () => {
  const guard = sidecarGuard({ BOT_EVAL_PYTHON: 'definitely-not-a-python', PYTHONPATH: '' });
  await assert.rejects(guard({ scope: SCOPE, changes: changes() }), /ENOENT|spawn/);
});

test('scope change parsing keeps duplicate paths out', () => {
  assert.deepEqual(parseScopeChanges([{ path: 'AGENTS.md', change: 'added' }]), [
    { path: 'AGENTS.md', change: 'added' },
  ]);
  assert.throws(() => parseScopeChanges([{ path: 'AGENTS.md', change: 'renamed' }]), /eval_invalid_changes/);
  assert.throws(() => parseScopeChanges([
    { path: 'AGENTS.md', change: 'added' },
    { path: 'AGENTS.md', change: 'modified' },
  ]), /eval_invalid_changes/);
});

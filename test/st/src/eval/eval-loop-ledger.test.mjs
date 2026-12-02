import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
import { createConsoleSkill, updateConsoleSkill } from '../../../../dist/roles/skill-library.js';
import { runEvalLoopCycle, EvalLoopSweep } from '../../../../dist/eval/loop.js';
import { listEvalCohorts } from '../../../../dist/eval/cohort.js';
import { listEvalAuthoringRuns } from '../../../../dist/eval/author.js';

const HEAD = 'a'.repeat(40);
const NOW_MS = Date.now();
const NOW = new Date(NOW_MS).toISOString();

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eval-loop-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'control.sqlite');
}

function skillMd(body) {
  return `---\nname: review-triage\ndescription: Structured review triage.\n---\n\n${body}`;
}

function seedRepository(store, id) {
  if (!store.get('SELECT 1 FROM accounts WHERE id=?', 'acct-1')) {
    store.run("INSERT INTO accounts(id,name,type,credentials,created_at) VALUES(?,?,?,'{}',?)", 'acct-1', 'acct', 'github_app', NOW);
  }
  store.run('INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', id, 'owner/' + id, 'owner-' + id, 'acct-1');
}

function seedRoles(store, repositoryId, skillIds) {
  const config = {
    schema: 2, revision: 1, enabled: true,
    controller: { role: 'manager', entries: { development: true, request: true, review: true, actions: true } },
    roles: [
      { role_id: 'manager', kind: 'controller', enabled: true, name: 'Manager', responsibility: 'Manage', persona_prompt: 'Manage.', skill_bundle_refs: [] },
      {
        role_id: 'reviewer', kind: 'observer', enabled: true, name: 'Reviewer', responsibility: 'Review', persona_prompt: 'Review.',
        skill_bundle_refs: [{ id: 'bundle-1', revision: 1, content_hash: 'x' }],
      },
    ],
    skills: [{
      id: 'bundle-1', revision: 1, content_hash: 'x',
      source: { type: 'library', items: skillIds.map(skillId => ({ skill_id: skillId, version: 1 })) },
      files: [],
    }],
  };
  store.run('INSERT INTO settings(key,value) VALUES(?,?)', 'roles:' + repositoryId, JSON.stringify(config));
}

function seedSkill(store, repositoryId, slug) {
  return createConsoleSkill(store, repositoryId, {
    slug,
    files: [{ path: 'SKILL.md', content: skillMd('# Checklist\n\nReport every defect.') }],
  }, 'admin').skill;
}

let sequence = 0;
function seedEpisode(store, repositoryId, skillId, signature) {
  sequence += 1;
  const taskId = `task-${repositoryId}-${sequence}`;
  store.run(
    `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,head_sha,input,phase,attempt,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    taskId, repositoryId, 'review.pr', 'succeeded', 'Review', 7, HEAD,
    '{"target":{"type":"pr","number":7}}', 'done', 1, NOW, NOW,
  );
  const signals = signature === 'review_missed_human_activity'
    ? { findings: 0, human_comments: 1, human_updates: 0, head_moves_after_review: 0 }
    : { findings: 1, human_comments: 0, human_reviews: 0, human_updates: 0, head_moves_after_review: 0 };
  const artifacts = skillId
    ? { model: 'local_config:pi@1.2.3', skills: [{ id: skillId, revision: 1, content_hash: 'x' }] }
    : { model: 'local_config:pi@1.2.3', skills: [] };
  store.run(
    `INSERT INTO eval_experiences(id,task_id,repository_id,work,role,model,harness,subject_kind,subject_number,head_sha,
       outcome,status,error_code,artifacts,signals,evidence,started_at,ended_at,recorded_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    `exp-${sequence}`, taskId, repositoryId, 'review', 'reviewer', 'local_config:pi@1.2.3', 'pi', 'pr', 7, HEAD,
    'delivered', 'completed', null, JSON.stringify(artifacts), JSON.stringify(signals),
    '[]', NOW, NOW, NOW,
  );
}

function answer() {
  return JSON.stringify({
    rationale: 'Make missed human activity a first-class finding.',
    files: [{ path: 'SKILL.md', content: skillMd('# Checklist\n\nRequire a finding whenever a human raised a concern.') }],
  });
}

function seedAuthoringRun(store, repositoryId, skillId, clusterKey, createdAt) {
  store.run(
    `INSERT INTO eval_authoring_runs(id,repository_id,skill_id,work,role,signature,cluster_key,parent_version,status,created_at,created_by)
     VALUES(?,?,?,?,?,?,?,?,'failed',?,?)`,
    'run-' + Math.random().toString(36).slice(2), repositoryId, skillId, 'review', 'reviewer',
    'review_missed_human_activity', clusterKey, 1, createdAt, 'admin',
  );
}

function seedCohort(store, repositoryId, skillId, status = 'active') {
  store.run(
    `INSERT INTO eval_cohorts(id,repository_id,name,work,role,skill_id,control_version,candidate_version,
       candidate_content_hash,traffic_bps,status,created_at,created_by,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    'cohort-' + Math.random().toString(36).slice(2), repositoryId, 'existing', 'review', 'reviewer',
    skillId, 1, 2, null, 500, status, NOW, 'admin', NOW,
  );
}

function setup(t) {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store, 'repo-1');
  const skill = seedSkill(store, 'repo-1', 'review-triage');
  seedRoles(store, 'repo-1', [skill.id]);
  for (let index = 0; index < 6; index += 1) seedEpisode(store, 'repo-1', skill.id, 'review_findings_without_followup');
  for (let index = 0; index < 5; index += 1) seedEpisode(store, 'repo-1', skill.id, 'review_missed_human_activity');
  return { store, skill };
}

const author = (store, overrides = {}) => runEvalLoopCycle(store, {
  repositoryId: 'repo-1',
  deps: { complete: async () => answer() },
  now: NOW_MS,
  ...overrides,
});

test('one cycle authors the highest-episode cluster and opens its cohort', async t => {
  const { store, skill } = setup(t);
  const result = await author(store);

  // The second cluster is not "considered" because the per-cycle cap stopped the scan before evaluating it.
  assert.equal(result.considered, 1);
  assert.equal(result.authored.length, 1);
  assert.equal(result.skipped.length, 0);
  assert.equal(result.considered, result.authored.length + result.skipped.length);
  assert.equal(result.authored[0].run.status, 'succeeded');
  assert.equal(result.authored[0].run.cluster_key, 'review:reviewer:review_findings_without_followup');
  assert.equal(result.authored[0].run.parent_version, 1);
  assert.equal(result.authored[0].run.candidate_version, 2);
  assert.ok(result.authored[0].cohort);
  assert.equal(listEvalCohorts(store, { repositoryId: 'repo-1' }).length, 1);
  // The cycle stops at the per-cycle cap instead of rewriting the same skill twice.
  assert.equal(store.get('SELECT latest_version FROM skills WHERE id=?', skill.id).latest_version, 2);
});

test('a second cluster on an already-authored skill is skipped', async t => {
  const { store } = setup(t);
  const result = await author(store, { max: 2 });
  assert.equal(result.authored.length, 1);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].reason, 'skill_already_authored');
});

test('a cluster below the episode threshold is not considered', async t => {
  const { store } = setup(t);
  const result = await author(store, { minEpisodes: 6 });
  assert.equal(result.considered, 1);
  assert.equal(result.authored.length, 1);
  assert.equal(result.skipped.length, 0);
});

test('a non-read-only role is skipped with a distinct reason', async t => {
  const { store } = setup(t);
  const raw = JSON.parse(store.get("SELECT value FROM settings WHERE key='roles:repo-1'").value);
  raw.roles.find(role => role.role_id === 'reviewer').kind = 'writer';
  store.run("UPDATE settings SET value=? WHERE key='roles:repo-1'", JSON.stringify(raw));
  const result = await author(store);
  assert.equal(result.authored.length, 0);
  assert.ok(result.skipped.every(skip => skip.reason === 'role_not_read_only'));
});

test('a cluster without artifact attribution is skipped', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store, 'repo-1');
  const skill = seedSkill(store, 'repo-1', 'review-triage');
  seedRoles(store, 'repo-1', [skill.id]);
  for (let index = 0; index < 5; index += 1) seedEpisode(store, 'repo-1', null, 'review_missed_human_activity');
  const result = await author(store);
  assert.equal(result.authored.length, 0);
  assert.ok(result.skipped.every(skip => skip.reason === 'no_console_skill'));
});

test('an unbounded console skill and a stale binding are both skipped', async t => {
  {
    const store = fixtureStore(database(t), randomBytes(32));
    t.after(() => store.close());
    seedRepository(store, 'repo-1');
    const bound = seedSkill(store, 'repo-1', 'review-triage');
    const unbound = seedSkill(store, 'repo-1', 'other-skill');
    seedRoles(store, 'repo-1', [bound.id]);
    for (let index = 0; index < 5; index += 1) seedEpisode(store, 'repo-1', unbound.id, 'review_missed_human_activity');
    const result = await author(store);
    assert.equal(result.authored.length, 0);
    assert.ok(result.skipped.every(skip => skip.reason === 'skill_not_bound'));
  }
  {
    const { store, skill } = setup(t);
    updateConsoleSkill(store, 'repo-1', skill.id, {
      expected_version: 1,
      files: [{ path: 'SKILL.md', content: skillMd('# v2') }],
    }, 'admin');
    const result = await author(store);
    assert.equal(result.authored.length, 0);
    assert.ok(result.skipped.every(skip => skip.reason === 'skill_version_mismatch'));
  }
});

test('an active cohort and the cooldown both block authoring', async t => {
  {
    const { store, skill } = setup(t);
    seedCohort(store, 'repo-1', skill.id);
    const result = await author(store);
    assert.equal(result.authored.length, 0);
    assert.ok(result.skipped.every(skip => skip.reason === 'active_cohort'));
  }
  {
    const { store, skill } = setup(t);
    seedAuthoringRun(store, 'repo-1', skill.id, 'review:reviewer:review_findings_without_followup', new Date(NOW_MS - 60 * 60_000).toISOString());
    seedAuthoringRun(store, 'repo-1', skill.id, 'review:reviewer:review_missed_human_activity', new Date(NOW_MS - 60 * 60_000).toISOString());
    const result = await author(store);
    assert.equal(result.authored.length, 0);
    assert.ok(result.skipped.every(skip => skip.reason === 'cooldown'));
  }
});

test('the per-day cap is enforced before any model call', async t => {
  const { store, skill } = setup(t);
  seedAuthoringRun(store, 'repo-1', skill.id, 'review:reviewer:review_missed_human_activity', new Date(NOW_MS - 60 * 60_000).toISOString());
  let calls = 0;
  const result = await author(store, {
    maxPerDay: 1,
    deps: { complete: async () => { calls += 1; return answer(); } },
  });
  assert.equal(calls, 0);
  assert.equal(result.authored.length, 0);
  assert.ok(result.skipped.every(skip => skip.reason === 'daily_cap'));
});

test('the daily cap is per repository, not shared across a multi-repository cycle', async t => {
  const { store } = setup(t);
  seedRepository(store, 'repo-2');
  const other = seedSkill(store, 'repo-2', 'review-triage');
  seedRoles(store, 'repo-2', [other.id]);
  for (let index = 0; index < 6; index += 1) seedEpisode(store, 'repo-2', other.id, 'review_findings_without_followup');
  for (let index = 0; index < 5; index += 1) seedEpisode(store, 'repo-2', other.id, 'review_missed_human_activity');

  const result = await author(store, { repositoryId: undefined, max: 3, maxPerDay: 1 });
  assert.equal(result.authored.length, 2);
  assert.deepEqual(result.authored.map(item => item.repository_id).sort(), ['repo-1', 'repo-2']);
  assert.equal(result.considered, result.authored.length + result.skipped.length);
  assert.equal(Number(store.get("SELECT count(*) n FROM eval_authoring_runs WHERE repository_id='repo-2'").n), 1);
});

test('a concurrent cycle is rejected instead of double-spending the cap', async t => {
  const { store } = setup(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const first = author(store, {
    deps: { complete: async () => { await gate; return answer(); } },
  });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(() => author(store), /eval_loop_running/);
  release();
  const result = await first;
  assert.equal(result.authored.length, 1);
});

test('a failed authoring does not stop later clusters', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store, 'repo-1');
  const failing = seedSkill(store, 'repo-1', 'failing-skill');
  const working = seedSkill(store, 'repo-1', 'working-skill');
  const config = {
    schema: 2, revision: 1, enabled: true,
    controller: { role: 'manager', entries: { review: true } },
    roles: [
      { role_id: 'manager', kind: 'controller', enabled: true, name: 'Manager', responsibility: 'Manage', persona_prompt: 'Manage.', skill_bundle_refs: [] },
      {
        role_id: 'reviewer', kind: 'observer', enabled: true, name: 'Reviewer', responsibility: 'Review', persona_prompt: 'Review.',
        skill_bundle_refs: [{ id: 'bundle-1', revision: 1, content_hash: 'x' }],
      },
    ],
    skills: [{
      id: 'bundle-1', revision: 1, content_hash: 'x',
      source: { type: 'library', items: [{ skill_id: failing.id, version: 1 }, { skill_id: working.id, version: 1 }] },
      files: [],
    }],
  };
  store.run('INSERT INTO settings(key,value) VALUES(?,?)', 'roles:repo-1', JSON.stringify(config));
  for (let index = 0; index < 6; index += 1) seedEpisode(store, 'repo-1', failing.id, 'review_findings_without_followup');
  for (let index = 0; index < 5; index += 1) seedEpisode(store, 'repo-1', working.id, 'review_missed_human_activity');

  const result = await author(store, {
    deps: {
      complete: async messages => {
        if (JSON.parse(messages[1].content).skill.id === failing.id) throw new Error('provider down');
        return answer();
      },
    },
  });
  assert.equal(result.authored.length, 1);
  assert.equal(result.authored[0].run.skill_id, working.id);
  assert.ok(result.skipped.some(skip => skip.reason === 'authoring_failed:eval_author_failed'));
  assert.equal(listEvalAuthoringRuns(store, { repositoryId: 'repo-1' }).runs.filter(run => run.status === 'failed').length, 1);
});

test('the periodic runner is explicit, records its result and never overlaps itself', async t => {
  const { store } = setup(t);
  let calls = 0;
  let release;
  const cycle = async () => {
    calls += 1;
    await new Promise(resolve => { release = resolve; });
    return {
      considered: 1,
      authored: [],
      skipped: [{ repository_id: 'repo-1', cluster_key: 'k', signature: 's', reason: 'daily_cap' }],
    };
  };
  const sweep = new EvalLoopSweep(store, { actor: 'system' }, cycle);
  sweep.start(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  sweep.start(60_000);
  assert.equal(calls, 1, 'a second start does not add a timer');
  release();
  await new Promise(resolve => setImmediate(resolve));
  const audit = store.get("SELECT * FROM audit WHERE action='eval.loop_cycle'");
  assert.ok(audit, 'an unattended cycle leaves an audit row');
  assert.match(String(audit.resource_id), /"daily_cap":1/);
  sweep.stop();
  sweep.stop();
});

test('a failed authoring attempt consumes the daily cap', async t => {
  const { store } = setup(t);
  let calls = 0;
  const result = await author(store, {
    maxPerDay: 1,
    max: 2,
    deps: { complete: async () => { calls += 1; throw new Error('provider down'); } },
  });
  assert.equal(calls, 1);
  assert.equal(result.authored.length, 0);
  assert.equal(result.skipped.filter(skip => skip.reason.startsWith('authoring_failed:')).length, 1);
  assert.equal(result.skipped.filter(skip => skip.reason === 'daily_cap').length, 1);
  assert.equal(listEvalAuthoringRuns(store, { repositoryId: 'repo-1' }).runs.length, 1);
});

test('an active cohort on another skill of the same role blocks before any model call', async t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  seedRepository(store, 'repo-1');
  const running = seedSkill(store, 'repo-1', 'running-skill');
  const failing = seedSkill(store, 'repo-1', 'failing-skill');
  seedRoles(store, 'repo-1', [running.id, failing.id]);
  seedCohort(store, 'repo-1', running.id);
  for (let index = 0; index < 5; index += 1) seedEpisode(store, 'repo-1', failing.id, 'review_missed_human_activity');

  let calls = 0;
  const result = await author(store, {
    deps: { complete: async () => { calls += 1; return answer(); } },
  });
  assert.equal(calls, 0);
  assert.equal(result.authored.length, 0);
  assert.ok(result.skipped.every(skip => skip.reason === 'active_cohort'));
});

test('a no-op rewrite neither counts as authored nor ends the cycle', async t => {
  const { store, skill } = setup(t);
  const unchanged = JSON.stringify({
    rationale: 'Nothing to change.',
    files: [{ path: 'SKILL.md', content: skillMd('# Checklist\n\nReport every defect.') }],
  });
  const result = await author(store, {
    max: 2,
    deps: { complete: async () => unchanged },
  });
  assert.equal(result.authored.length, 0);
  assert.ok(result.skipped.length >= 2);
  assert.ok(result.skipped.every(skip => skip.reason === 'no_change'));
  assert.equal(store.get('SELECT latest_version FROM skills WHERE id=?', skill.id).latest_version, 1);
  assert.equal(listEvalCohorts(store, { repositoryId: 'repo-1' }).length, 0);
  assert.equal(result.considered, result.skipped.length);
});

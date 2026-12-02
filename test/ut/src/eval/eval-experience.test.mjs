import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEvalExperienceArtifacts,
  evalExperienceOutcome,
  evalExperienceWork,
  isEvalExperienceTerminal,
  parseEvalSkillRef,
  pickEvalExperienceRun,
  toEvalExperienceView,
} from '../../../../dist/eval/experience.js';

test('a task kind and its contract endpoint map onto one delivery kind', () => {
  assert.equal(evalExperienceWork('review.pr'), 'review');
  assert.equal(evalExperienceWork('review.issue'), 'review');
  assert.equal(evalExperienceWork('development.issue'), 'development');
  assert.equal(evalExperienceWork('task.development'), 'development');
  assert.equal(evalExperienceWork('task.request', 'review'), 'review');
  assert.equal(evalExperienceWork('task.request', 'reviewable_pull_request'), 'development');
  assert.equal(evalExperienceWork('task.request', 'report'), 'request');
  assert.equal(evalExperienceWork('task.request'), 'request');
  assert.equal(evalExperienceWork('release.observe'), 'other');
});

test('only completed task statuses count as terminal', () => {
  for (const status of ['succeeded', 'completed', 'pr_opened', 'failed', 'cancelled', 'superseded']) {
    assert.equal(isEvalExperienceTerminal(status), true, status);
  }
  for (const status of ['queued', 'running', 'paused', 'waiting_help', 'retry_wait', 'needs_replan']) {
    assert.equal(isEvalExperienceTerminal(status), false, status);
  }
});

test('task status maps onto the ledger outcome without inventing success', () => {
  assert.equal(evalExperienceOutcome('succeeded'), 'delivered');
  assert.equal(evalExperienceOutcome('completed'), 'delivered');
  assert.equal(evalExperienceOutcome('pr_opened'), 'pr_opened');
  assert.equal(evalExperienceOutcome('failed'), 'failed');
  assert.equal(evalExperienceOutcome('cancelled'), 'cancelled');
  assert.equal(evalExperienceOutcome('superseded'), 'superseded');
  assert.equal(evalExperienceOutcome('running'), 'open');
  assert.equal(evalExperienceOutcome('needs_help'), 'open');
});

test('the delivery run is the latest non-manager role run', () => {
  const runs = [
    { id: 'manager', role: 'manager' },
    { id: 'dev', role: 'dev' },
    { id: 'manager-2', role: 'manager' },
  ];
  assert.equal(pickEvalExperienceRun(runs).id, 'dev');
  assert.equal(pickEvalExperienceRun([{ id: 'a' }, { id: 'b' }]).id, 'b');
  assert.equal(pickEvalExperienceRun([{ id: 'manager', role: 'manager' }]).id, 'manager');
  assert.equal(pickEvalExperienceRun([]), null);
});

test('a pinned skill revision is parsed without guessing', () => {
  assert.deepEqual(parseEvalSkillRef('skill-1@3:deadbeef'), { id: 'skill-1', revision: 3, content_hash: 'deadbeef' });
  assert.equal(parseEvalSkillRef('skill-1'), null);
  assert.equal(parseEvalSkillRef('skill-1@x:deadbeef'), null);
  assert.equal(parseEvalSkillRef(undefined), null);
});

test('artifacts come from the run context, and absent context stays unknown', () => {
  const runs = [
    {
      id: 'run-1', role: 'reviewer', role_version: 'reviewer@4', harness: 'pi', harness_version: '1.2.3',
      run_context: JSON.stringify({
        role_revision: 'reviewer@4:config:7',
        skill_revisions: ['skill-1@3:deadbeef', 'skill-2@1:cafe'],
        harness_revision: 'pi@1.2.3',
        model_revision: 'local_config:pi@1.2.3',
        policy_revision: 'cap@2',
      }),
    },
    {
      id: 'run-2', role: 'manager', role_version: 'manager@1', harness: 'pi', harness_version: '1.2.3',
      run_context: null,
    },
  ];
  const artifacts = buildEvalExperienceArtifacts(runs);
  assert.equal(artifacts.role, 'reviewer');
  assert.equal(artifacts.role_revision, 'reviewer@4:config:7');
  assert.deepEqual(artifacts.skills, [
    { id: 'skill-1', revision: 3, content_hash: 'deadbeef' },
    { id: 'skill-2', revision: 1, content_hash: 'cafe' },
  ]);
  assert.equal(artifacts.harness, 'pi@1.2.3');
  assert.equal(artifacts.model, 'local_config:pi@1.2.3');
  assert.equal(artifacts.policy_revision, 'cap@2');
  assert.deepEqual(artifacts.runs.map(run => run.role), ['reviewer', 'manager']);

  const fallback = buildEvalExperienceArtifacts([{ id: 'old', role: 'dev', harness: 'codex', harness_version: '0.9' }]);
  assert.equal(fallback.role, 'dev');
  assert.equal(fallback.harness, 'codex@0.9');
  assert.equal(fallback.model, null);
  assert.equal(fallback.role_revision, null);
});

test('the view parses stored JSON and keeps an absent verifier absent', () => {
  const view = toEvalExperienceView({
    id: 'exp-1', task_id: 'task-1', run_id: 'run-1', repository_id: 'repo-1', work: 'review',
    role: 'reviewer', model: 'local_config:pi@1.2.3', harness: 'pi@1.2.3', subject_kind: 'pull_request',
    subject_number: 7, head_sha: 'a'.repeat(40), outcome: 'delivered', status: 'succeeded', error_code: null,
    artifacts: '{"role":"reviewer","role_revision":"reviewer@4","skills":[],"harness":"pi@1.2.3","model":null,"policy_revision":null,"runs":[]}',
    signals: '{"attempts":1,"findings":2}',
    evidence: '["task:task-1","task_runs:run-1"]',
    started_at: '2026-01-01T00:00:00.000Z', ended_at: '2026-01-01T00:01:00.000Z',
    recorded_at: '2026-01-01T00:02:00.000Z',
  });
  assert.equal(view.work, 'review');
  assert.equal(view.outcome, 'delivered');
  assert.equal(view.subject_number, 7);
  assert.equal(view.artifacts.role_revision, 'reviewer@4');
  assert.deepEqual(view.evidence, ['task:task-1', 'task_runs:run-1']);
  assert.equal(view.signals.attempts, 1);
  assert.equal(view.signals.findings, 2);
});

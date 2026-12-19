// test-set: plan-first-ut unit checks for plan-first mode, validation, paths and gate
// Unit tests for #49 S4 plan-first checkpoint: project mode parsing, plan validation, deterministic
// protected/security-sensitive path classification, prompt/tool contract and the confirm-mode write gate.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PLAN_FIRST_MODE, PLAN_FIRST_CONFIRM_CODE, PLAN_FIRST_GATED_TOOLS, PLAN_FIRST_TIMEOUT_CODE, PLAN_FIRST_TIMEOUT_MS,
  isSecuritySensitivePath, planFirstBlockedTool, planFirstGateRequired, planFirstModeFromGates, planFirstModeFromPolicy,
  planFirstPrompt, planFirstTool, validatePlanFirstPlan,
} from '../../../../dist/tasks/plan-first.js';

const state = (over = {}) => ({
  mode: 'confirm', plan: null, decision: null, accepted: false, needs_confirmation: true,
  adjustment: null, timed_out: false, timeout_at: null, ...over,
});
const validPlan = (over = {}) => ({
  understanding: 'Add the plan-first checkpoint before code edits.',
  files: ['src/tasks/plan-first.ts', './src/tasks/plan-first.ts', 'docs/design/dispatch-and-tasks.md'],
  estimated_changed_lines: 120,
  verification: ['npm test -- test/ut/src/tasks/plan-first.test.mjs'],
  assumptions: ['Existing task history is durable.'],
  uncertainties: [],
  risk_types: [],
  ...over,
});

test('plan-first defaults to transparent straight-through and reads confirm from project delivery gates', () => {
  assert.equal(DEFAULT_PLAN_FIRST_MODE, 'transparent');
  assert.equal(planFirstModeFromGates(undefined), 'transparent');
  assert.equal(planFirstModeFromGates('not-json'), 'transparent');
  assert.equal(planFirstModeFromGates(JSON.stringify({ pull_request_qa: true })), 'transparent');
  assert.equal(planFirstModeFromGates({ plan_first_mode: 'unknown' }), 'transparent');
  assert.equal(planFirstModeFromGates({ plan_first_mode: 'confirm' }), 'confirm');
  assert.equal(planFirstModeFromGates('{"plan_first_mode":"confirm"}'), 'confirm');
  assert.equal(planFirstModeFromPolicy(undefined), 'transparent');
  assert.equal(planFirstModeFromPolicy({ delivery_gates: '{"plan_first_mode":"confirm","pull_request_qa":false}' }), 'confirm');
  assert.equal(PLAN_FIRST_TIMEOUT_MS, 30 * 60_000);
  assert.equal(PLAN_FIRST_CONFIRM_CODE, 'plan_first_confirmation');
  assert.equal(PLAN_FIRST_TIMEOUT_CODE, 'plan_first_timeout');
});

test('plan validation accepts the documented fields, normalizes file paths and fails closed on bad input', () => {
  const ok = validatePlanFirstPlan(validPlan());
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value.files, ['src/tasks/plan-first.ts', 'docs/design/dispatch-and-tasks.md']);
  assert.equal(ok.value.understanding, validPlan().understanding);

  for (const bad of [
    { ...validPlan(), extra: 'nope' },
    { ...validPlan(), understanding: '   ' },
    { ...validPlan(), files: [] },
    { ...validPlan(), files: ['..'] },
    { ...validPlan(), estimated_changed_lines: 1.5 },
    { ...validPlan(), estimated_changed_lines: -1 },
    { ...validPlan(), verification: [] },
    { ...validPlan(), risk_types: ['x'.repeat(65)] },
  ]) {
    assert.equal(validatePlanFirstPlan(bad).ok, false, JSON.stringify(bad).slice(0, 120));
  }
  assert.deepEqual(validatePlanFirstPlan(null), { ok: false, errors: ['plan must be an object'] });
});

test('security-sensitive paths include workflows, approval/identity/security modules, env and credential files', () => {
  for (const path of [
    '.github/workflows/ci.yml', 'AGENTS.md', '.env', '.env.production', 'config/secrets.json',
    'src/approval/desk.ts', 'src/identity/sso.ts', 'src/core/security.ts', 'src/tasks/grants.ts',
    'runner/credential-redaction.js', 'deploy/credentials.yaml',
  ]) assert.equal(isSecuritySensitivePath(path), true, path);
  for (const path of ['src/tasks/progress.ts', 'docs/features/console-and-workspace.md', 'test/ut/src/tasks/a.test.mjs', 'static/shell.css']) {
    assert.equal(isSecuritySensitivePath(path), false, path);
  }
});

test('confirm-mode gate stays closed before confirm and opens only for an accepted plan or transparent mode', () => {
  assert.equal(planFirstGateRequired(true, 'confirm', state()), true, 'no plan yet');
  assert.equal(planFirstGateRequired(true, 'confirm', state({ needs_confirmation: true, timed_out: true })), true, 'timed out stays gated');
  assert.equal(planFirstGateRequired(true, 'confirm', state({ adjustment: 'touch only src/a.ts' })), true, 'adjustment requires a revised plan');
  assert.equal(planFirstGateRequired(true, 'confirm', state({ accepted: true, needs_confirmation: false })), false, 'human confirmed');
  assert.equal(planFirstGateRequired(true, 'confirm', state({ accepted: true, needs_confirmation: false, decision: { action: 'confirm' } })), false);
  assert.equal(planFirstGateRequired(false, 'confirm', state()), false, 'read-only actors are not gated');
  assert.equal(planFirstGateRequired(true, 'transparent', state({ accepted: false })), false, 'transparent is straight-through');
});

test('confirm-mode gate blocks github_write and every workspace or external side-effect tool, not read-only tools', () => {
  for (const name of ['write_file', 'run_command', 'push_bot_branch', 'github_write', 'dispatch_workflow',
    'create_pull_request', 'download_artifact', 'fetch_github_media', 'post_review', 'rerun_failed_run',
    'write_board_data', 'report_development_milestone']) {
    assert.equal(planFirstBlockedTool(name, {}, []), 'plan_first_required', name);
    assert.ok(PLAN_FIRST_GATED_TOOLS.includes(name), name);
  }
  assert.equal(planFirstBlockedTool('delegate_role', { role: 'dev' }, []), 'plan_first_required');
  assert.equal(planFirstBlockedTool('delegate_role', { role: 'writer-a' }, [{ role_id: 'writer-a', kind: 'writer' }]), 'plan_first_required');
  for (const [name, args, roles] of [
    ['read_file', {}, []], ['github_read', {}, []], ['submit_plan', {}, []], ['submit_report', {}, []],
    ['delegate_role', { role: 'reviewer' }, [{ role_id: 'reviewer', kind: 'observer' }]],
  ]) assert.equal(planFirstBlockedTool(name, args, roles), null, name);
});

test('prompt and tool describe both modes and the high-risk pause without broadening permissions', () => {
  const transparent = planFirstPrompt('transparent', state({ mode: 'transparent', accepted: true }));
  assert.match(transparent, /transparent mode/);
  assert.match(transparent, /submit_plan/);
  const confirm = planFirstPrompt('confirm', state());
  assert.match(confirm, /confirm mode/);
  assert.match(confirm, /confirm\/adjust\/cancel/);
  const adjusted = planFirstPrompt('confirm', state({ adjustment: 'Keep the API unchanged.' }));
  assert.match(adjusted, /Keep the API unchanged\./);
  assert.match(adjusted, /revised plan/);
  const tool = planFirstTool();
  assert.equal(tool.function.name, 'submit_plan');
  assert.deepEqual(tool.function.parameters.required, ['understanding', 'files', 'estimated_changed_lines', 'verification']);
  assert.equal(tool.function.parameters.additionalProperties, false);
  assert.deepEqual(Object.keys(tool.function.parameters.properties).sort(), [
    'assumptions', 'estimated_changed_lines', 'files', 'risk_types', 'uncertainties', 'understanding', 'verification',
  ]);
  assert.match(tool.function.description, />=10 files, >=300 changed lines/);
});

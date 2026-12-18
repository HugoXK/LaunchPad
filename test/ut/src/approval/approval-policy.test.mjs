import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  APPROVAL_POLICY_DEFINITIONS_VERSION,
  defaultApprovalPolicy,
  parseApprovalPolicy,
  evaluateApproval,
  detectPlatformFloor,
  normalizeRepoPath,
  PLATFORM_RISK_TYPES,
  PLATFORM_RISK_TYPE_IDS,
} from '../../../../dist/approval/index.js';

const risk = (overrides = {}) => ({
  id: 'routine',
  name: 'Routine change',
  description: 'Small low-risk change with tests.',
  required_approvals: 1,
  ...overrides,
});

const policy = (overrides = {}) => parseApprovalPolicy({
  mode: 'enforced',
  background: 'Test project',
  risk_types: [],
  invariants: [{ id: 'no_secret_in_logs', description: 'Never log credentials.' }],
  human_decision_triggers: ['Billing or entitlement changes'],
  ...overrides,
});

test('policy validation: defaults are safe, schema errors reject with details', () => {
  const defaults = defaultApprovalPolicy();
  assert.equal(defaults.mode, 'shadow');
  assert.equal(defaults.definitions_version, APPROVAL_POLICY_DEFINITIONS_VERSION);
  assert.deepEqual(defaults.risk_types, []);

  const parsed = parseApprovalPolicy({
    mode: 'shadow',
    risk_types: [risk({ id: 'low_risk', required_approvals: 0, required_signals: ['ci_green'] })],
  });
  assert.equal(parsed.definitions_version, APPROVAL_POLICY_DEFINITIONS_VERSION);
  assert.equal(parsed.risk_types[0].required_approvals, 0);
  assert.equal(parsed.risk_types[0].self_approval_counts, false);
  assert.equal(parsed.risk_types[0].ai_approval_allowed, false);
  assert.equal(parsed.risk_types[0].auto_enqueue_when_green, false);
  assert.equal(parsed.risk_types[0].high_risk_sla_hours, 24);
  assert.deepEqual(parsed.risk_types[0].positive_examples, []);
  assert.deepEqual(parsed.human_decision_triggers, []);

  const invalid = [
    { risk_types: [{ name: 'missing id', required_approvals: 1 }] },
    { risk_types: [risk({ required_approvals: 3 })] },
    { risk_types: [risk({ required_approvals: '1' })] },
    { risk_types: [risk({ id: 'platform:workflow_change' })] },
    { risk_types: [risk({ id: 'bad id' })] },
    { risk_types: [risk(), risk()] },
    { risk_types: [risk({ required_signals: ['not_a_signal'] })] },
    { risk_types: [risk({ required_signals: ['ci_green', 'ci_green'] })] },
    { risk_types: [risk({ self_approval_counts: 'yes' })] },
    { risk_types: [risk({ high_risk_sla_hours: 721 })] },
    { risk_types: [risk({ unexpected: true })] },
    { mode: 'auto' },
    { definitions_version: 'old' },
    { background: 'x'.repeat(8001) },
    { invariants: [{ id: 'Bad Id', description: 'x' }] },
    { invariants: [{ id: 'a', description: 'x' }, { id: 'a', description: 'y' }] },
    { human_decision_triggers: 'not-an-array' },
    { unknown_top_level: true },
  ];
  for (const candidate of invalid) {
    assert.throws(
      () => parseApprovalPolicy(candidate),
      (error) => error?.code === 'approval_policy_invalid' && Array.isArray(error?.detail?.errors) && error.detail.errors.length > 0,
      `expected rejection for ${JSON.stringify(candidate)}`,
    );
  }
  assert.throws(() => parseApprovalPolicy(null), (error) => error?.code === 'approval_policy_invalid');
  // Platform risk type ids are reserved and can never be shadowed by a project policy.
  assert.ok(PLATFORM_RISK_TYPE_IDS.includes('platform:workflow_change'));
  assert.equal(PLATFORM_RISK_TYPES['platform:workflow_change'].auto_enqueue_when_green, false);
});

test('deterministic platform floor: protected paths, normalization, flags and adversarial variants', () => {
  assert.equal(normalizeRepoPath('./docs/../.github/workflows/ci.yml'), '.github/workflows/ci.yml');
  assert.equal(normalizeRepoPath('.github\\workflows\\ci.yml'), '.github/workflows/ci.yml');
  assert.equal(normalizeRepoPath('  //src//a.ts  '), 'src/a.ts');
  assert.equal(normalizeRepoPath('..'), null);

  const hitIds = (files, extra = {}) => detectPlatformFloor({ files, ...extra }).map(hit => hit.risk_type_id).sort();
  assert.deepEqual(hitIds(['src/index.ts', 'docs/guide.md']), []);
  for (const file of [
    '.github/workflows/ci.yml',
    '.github/workflows/release/deploy.yml',
    '.github/workflows',
    './.github/workflows/ci.yml',
    'docs/../.github/workflows/ci.yml',
    '.github\\workflows\\ci.yml',
  ]) {
    assert.ok(hitIds([file]).includes('platform:workflow_change'), `workflow floor missed ${file}`);
  }
  for (const file of ['AGENTS.md', 'CLAUDE.md', '.agents/skills/review/SKILL.md', '.agents/skills', '.pi/skills/tips.md']) {
    assert.ok(hitIds([file]).includes('platform:trusted_instructions'), `instruction floor missed ${file}`);
  }
  for (const file of ['docs/AGENTS.md', 'src/CLAUDE.md', '.agents/other/SKILL.md', '.github/ISSUE_TEMPLATE.md', 'src/workflows/ci.yml']) {
    assert.ok(!hitIds([file]).includes('platform:trusted_instructions'), `false positive ${file}`);
    assert.ok(!hitIds([file]).includes('platform:workflow_change'), `false positive workflow ${file}`);
  }
  for (const file of ['.launchpad/approval-policy.json', '.launchpad/approval-policy.yaml', '.launchpad/approval/policy.json']) {
    assert.ok(hitIds([file]).includes('platform:policy_config'), `policy floor missed ${file}`);
  }
  const flagged = detectPlatformFloor({ files: ['src/a.ts'], policy_changed: true });
  assert.equal(flagged[0].risk_type_id, 'platform:policy_config');
  assert.ok(flagged[0].codes.includes('policy_changed'));
});

test('risk tiering synthesis: strictest requirement wins across 0/1/2 approvers, floor and fallback', () => {
  const p = policy({
    risk_types: [
      risk({ id: 'low', required_approvals: 0, required_signals: ['ci_green', 'unit_green'], auto_enqueue_when_green: true }),
      risk({ id: 'medium', required_approvals: 1, ai_approval_allowed: true, self_approval_counts: true, required_signals: ['ci_green'], auto_enqueue_when_green: true }),
      risk({ id: 'high', required_approvals: 2, high_risk_sla_hours: 48 }),
    ],
  });

  // No configured risk type matched: safe fallback requires one human maintainer and never auto-enqueues.
  const fallback = evaluateApproval(p, {});
  assert.equal(fallback.fallback_used, true);
  assert.equal(fallback.required_approvals, 1);
  assert.equal(fallback.required_signals.length, 0);
  assert.equal(fallback.would_allow_merge, false);
  assert.equal(fallback.would_auto_enqueue, false);
  assert.deepEqual(fallback.matched_risk_types.map(t => t.id), ['platform:unclassified']);

  // Low risk: zero approvals, auto-enqueue only once every required green signal is present.
  const lowPending = evaluateApproval(p, { matched_risk_type_ids: ['low'], signals: ['ci_green'] });
  assert.equal(lowPending.required_approvals, 0);
  assert.equal(lowPending.approval_satisfied, true);
  assert.deepEqual(lowPending.missing_signals, ['unit_green']);
  assert.equal(lowPending.would_auto_enqueue, false);
  assert.equal(lowPending.auto_enqueue_allowed, false);
  const lowGreen = evaluateApproval(p, { matched_risk_type_ids: ['low'], signals: ['unit_green', 'ci_green'] });
  assert.equal(lowGreen.would_auto_enqueue, true);
  assert.equal(lowGreen.auto_enqueue_allowed, true);
  assert.equal(lowGreen.block_merge, false);

  // Medium: AI approval allowed and author self-approval allowed; non-maintainer and duplicate approvals ignored.
  const medium = evaluateApproval(p, {
    matched_risk_type_ids: ['medium'],
    signals: ['ci_green'],
    author: 'alice',
    approvals: [
      { kind: 'ai', login: 'launchpad-ai' },
      { kind: 'human', login: 'outsider', is_maintainer: false },
      { kind: 'ai', login: 'launchpad-ai' },
    ],
  });
  assert.equal(medium.required_approvals, 1);
  assert.equal(medium.qualifying_approvals, 1);
  assert.equal(medium.approval_satisfied, true);
  assert.equal(medium.ai_approval_allowed, true);
  assert.equal(medium.self_approval_counts, true);
  assert.ok(medium.ignored_approvals.some(a => a.actor === 'outsider' && a.reason === 'not_maintainer'));
  assert.ok(medium.ignored_approvals.some(a => a.actor === 'launchpad-ai' && a.reason === 'duplicate'));
  assert.equal(medium.would_auto_enqueue, true);
  const mediumSelf = evaluateApproval(p, {
    matched_risk_type_ids: ['medium'],
    author: 'alice',
    approvals: [{ kind: 'human', login: 'alice', is_maintainer: true }],
  });
  assert.equal(mediumSelf.approval_satisfied, true, 'self approval counts when every matched type allows it');

  // High: two human maintainer approvals, no AI, no self approval, no auto-enqueue, SLA 48h.
  const high = evaluateApproval(p, {
    matched_risk_type_ids: ['high'],
    author: 'alice',
    signals: ['ci_green', 'unit_green', 'e2e_green', 'review_clean', 'security_clean', 'ai_review_clean'],
    approvals: [
      { kind: 'ai', login: 'launchpad-ai' },
      { kind: 'human', login: 'alice', is_maintainer: true, is_author: true },
      { kind: 'human', login: 'bob', is_maintainer: true },
    ],
  });
  assert.equal(high.required_approvals, 2);
  assert.equal(high.ai_approval_allowed, false);
  assert.equal(high.self_approval_counts, false);
  assert.equal(high.qualifying_approvals, 1);
  assert.equal(high.approval_satisfied, false);
  assert.equal(high.missing_approvals, 1);
  assert.equal(high.block_merge, true);
  assert.equal(high.would_auto_enqueue, false);
  assert.equal(high.high_risk_sla_hours, 48);
  assert.ok(high.ignored_approvals.some(a => a.actor === 'alice' && a.reason === 'self_approval_not_counted'));
  assert.ok(high.ignored_approvals.some(a => a.actor === 'launchpad-ai' && a.reason === 'ai_approval_not_allowed'));
  const highDone = evaluateApproval(p, {
    matched_risk_type_ids: ['high'],
    approvals: [
      { kind: 'human', login: 'bob', is_maintainer: true },
      { kind: 'human', login: 'carol', is_maintainer: true },
    ],
  });
  assert.equal(highDone.approval_satisfied, true);
  assert.equal(highDone.block_merge, false);
  assert.equal(highDone.auto_enqueue_allowed, false);

  // Multiple matched types take the strictest requirement of each dimension.
  const combined = evaluateApproval(p, {
    matched_risk_type_ids: ['low', 'medium', 'high'],
    signals: ['ci_green'],
    approvals: [
      { kind: 'human', login: 'bob', is_maintainer: true },
      { kind: 'human', login: 'carol', is_maintainer: true },
    ],
  });
  assert.equal(combined.required_approvals, 2);
  assert.equal(combined.approval_satisfied, true);
  assert.equal(combined.ai_approval_allowed, false);
  assert.equal(combined.self_approval_counts, false);
  assert.equal(combined.auto_enqueue_when_green, false);
  assert.equal(combined.would_auto_enqueue, false);
  assert.equal(combined.high_risk_sla_hours, 48);
  assert.deepEqual(combined.matched_risk_types.map(t => t.id), ['low', 'medium', 'high']);
});

test('fail-closed floor: protected changes, unknown risk ids and classifier errors never auto-enqueue or count AI/self', () => {
  const p = policy({
    risk_types: [risk({ id: 'low', required_approvals: 0, auto_enqueue_when_green: true, required_signals: ['ci_green'] })],
  });
  const green = ['ci_green'];
  const human = { kind: 'human', login: 'maint', is_maintainer: true, is_author: true };

  for (const files of [['.github/workflows/ci.yml'], ['AGENTS.md'], ['.agents/skills/x/SKILL.md'], ['.launchpad/approval-policy.json']]) {
    const shadowResult = evaluateApproval({ ...p, mode: 'shadow' }, {
      files, matched_risk_type_ids: ['low'], signals: green, author: 'maint', approvals: [human],
    });
    assert.equal(shadowResult.floor_triggered, true);
    assert.equal(shadowResult.would_auto_enqueue, false, `floor allowed auto-enqueue for ${files}`);
    assert.equal(shadowResult.auto_enqueue_allowed, false);
    assert.equal(shadowResult.block_merge, false, 'shadow mode never blocks');
    assert.ok(shadowResult.floor_hits.some(hit => hit.files.includes(files[0])));

    const enforced = evaluateApproval(p, { files, matched_risk_type_ids: ['low'], signals: green, author: 'maint', approvals: [human] });
    assert.equal(enforced.required_approvals, 1, 'floor raises a 0-approval risk type to one human maintainer');
    assert.equal(enforced.qualifying_approvals, 0, 'floor never counts the author self approval');
    assert.equal(enforced.block_merge, true);
    assert.equal(enforced.auto_enqueue_allowed, false);
    assert.equal(enforced.would_allow_merge, false);
    assert.ok(enforced.ignored_approvals.some(a => a.reason === 'self_approval_not_counted'));

    const satisfied = evaluateApproval(p, {
      files, matched_risk_type_ids: ['low'], signals: green,
      approvals: [{ kind: 'human', login: 'bob', is_maintainer: true }, { kind: 'ai', login: 'launchpad-ai' }],
    });
    assert.equal(satisfied.required_approvals, 1);
    assert.equal(satisfied.approval_satisfied, true);
    assert.equal(satisfied.block_merge, false, 'a human maintainer may still merge after approval');
    assert.equal(satisfied.would_allow_merge, true);
    assert.equal(satisfied.would_auto_enqueue, false, 'floor always forbids auto-enqueue');
    assert.equal(satisfied.auto_enqueue_allowed, false);
    assert.equal(satisfied.ai_approval_allowed, false);
  }

  // Classifier error fails closed even with a low-risk match and all signals green.
  const errored = evaluateApproval(p, {
    matched_risk_type_ids: ['low'], classifier_error: true, signals: green, approvals: [{ kind: 'human', login: 'bob', is_maintainer: true }],
  });
  assert.equal(errored.classifier_error, true);
  assert.equal(errored.floor_triggered, true);
  assert.equal(errored.required_approvals, 1);
  assert.equal(errored.would_auto_enqueue, false);
  assert.equal(errored.block_merge, false);
  const erroredPending = evaluateApproval(p, { classifier_error: true });
  assert.equal(erroredPending.approval_satisfied, false);
  assert.equal(erroredPending.block_merge, true);

  // A classifier output naming an unknown risk type is a classifier failure, not an empty classification.
  for (const ids of [['unknown_type'], ['low', 'deleted_type']]) {
    const result = evaluateApproval(p, { matched_risk_type_ids: ids, signals: green, approvals: [{ kind: 'human', login: 'bob', is_maintainer: true }] });
    assert.equal(result.classifier_error, true, JSON.stringify(ids));
    assert.equal(result.floor_triggered, true);
    assert.equal(result.would_auto_enqueue, false);
    assert.ok(result.matched_risk_types.some(t => t.id === 'platform:classifier_error'));
  }

  // A policy change itself is a floor event even with no protected file path.
  const selfPolicy = evaluateApproval(p, { policy_changed: true, signals: green });
  assert.equal(selfPolicy.floor_triggered, true);
  assert.ok(selfPolicy.floor_hits.some(hit => hit.risk_type_id === 'platform:policy_config'));
});

test('shadow mode is advisory only; enforced mode blocks merge until approvals are satisfied', () => {
  const shadowPolicy = policy({
    mode: 'shadow',
    risk_types: [risk({ id: 'medium', required_approvals: 1, auto_enqueue_when_green: true, required_signals: ['ci_green'] })],
  });
  const pending = evaluateApproval(shadowPolicy, { matched_risk_type_ids: ['medium'], signals: ['ci_green'] });
  assert.equal(pending.mode, 'shadow');
  assert.equal(pending.shadow, true);
  assert.equal(pending.approval_satisfied, false);
  assert.equal(pending.would_allow_merge, false);
  assert.equal(pending.would_auto_enqueue, false);
  assert.equal(pending.block_merge, false, 'shadow never blocks');
  assert.equal(pending.auto_enqueue_allowed, false, 'shadow never auto-enqueues');

  const approved = evaluateApproval(shadowPolicy, {
    matched_risk_type_ids: ['medium'], signals: ['ci_green'], approvals: [{ kind: 'human', login: 'bob', is_maintainer: true }],
  });
  assert.equal(approved.approval_satisfied, true);
  assert.equal(approved.would_auto_enqueue, true, 'advisory preview shows what enforced mode would do');
  assert.equal(approved.auto_enqueue_allowed, false, 'shadow still does not enqueue');

  const enforced = evaluateApproval(policy({
    mode: 'enforced',
    risk_types: [risk({ id: 'medium', required_approvals: 1, auto_enqueue_when_green: true, required_signals: ['ci_green'] })],
  }), { matched_risk_type_ids: ['medium'], signals: ['ci_green'] });
  assert.equal(enforced.block_merge, true);
  assert.equal(evaluateApproval(policy({
    mode: 'enforced',
    risk_types: [risk({ id: 'medium', required_approvals: 1, auto_enqueue_when_green: true, required_signals: ['ci_green'] })],
  }), {
    matched_risk_type_ids: ['medium'], signals: ['ci_green'], approvals: [{ kind: 'human', login: 'bob', is_maintainer: true }],
  }).auto_enqueue_allowed, true);
});

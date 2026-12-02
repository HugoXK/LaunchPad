import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyEvalExperienceFailure } from '../../../../dist/eval/diagnose.js';

const base = { attempts: 1, phase: 'done', error_code: null };

test('a failed task is named with its error code', () => {
  assert.deepEqual(
    classifyEvalExperienceFailure({ work: 'review', outcome: 'failed', error_code: 'acceptance_failed', signals: base }),
    ['task_failed:acceptance_failed'],
  );
  assert.deepEqual(
    classifyEvalExperienceFailure({ work: 'review', outcome: 'failed', error_code: null, signals: base }),
    ['task_failed'],
  );
});

test('review signals turn into observable hypotheses, not root causes', () => {
  assert.deepEqual(
    classifyEvalExperienceFailure({
      work: 'review', outcome: 'delivered', error_code: null,
      signals: { ...base, findings: 0, human_comments: 2, human_updates: 2 },
    }),
    ['review_missed_human_activity'],
  );
  assert.deepEqual(
    classifyEvalExperienceFailure({
      work: 'review', outcome: 'delivered', error_code: null,
      signals: { ...base, findings: 2, human_updates: 0, head_moves_after_review: 0 },
    }),
    ['review_findings_without_followup'],
  );
  assert.deepEqual(
    classifyEvalExperienceFailure({
      work: 'review', outcome: 'delivered', error_code: null,
      signals: { ...base, findings: 1, human_updates: 0, head_moves_after_review: 1 },
    }),
    [],
  );
});

test('an unknown merge state is never read as unmerged', () => {
  assert.deepEqual(
    classifyEvalExperienceFailure({
      work: 'review', outcome: 'delivered', error_code: null,
      signals: { ...base, findings: 1, human_updates: 0, subject_closed: true, subject_merged: false },
    }),
    ['review_findings_without_followup'],
  );
  assert.deepEqual(
    classifyEvalExperienceFailure({
      work: 'review', outcome: 'delivered', error_code: null,
      signals: { ...base, findings: 1, human_updates: 1, subject_closed: true, subject_merged: false, subject_merge_known: true },
    }),
    ['review_subject_closed_unmerged'],
  );
});

test('development outcomes distinguish a missing PR from a closed one', () => {
  assert.deepEqual(
    classifyEvalExperienceFailure({ work: 'development', outcome: 'delivered', error_code: null, signals: base }),
    ['development_no_pull_request'],
  );
  assert.deepEqual(
    classifyEvalExperienceFailure({
      work: 'development', outcome: 'pr_opened', error_code: null,
      signals: { ...base, pr_number: 12, pr_state: 'closed', merged: false, merged_known: true },
    }),
    ['development_pr_closed_unmerged'],
  );
  assert.deepEqual(
    classifyEvalExperienceFailure({
      work: 'development', outcome: 'pr_opened', error_code: null,
      signals: { ...base, pr_number: 12, pr_state: 'closed', merged: false },
    }),
    [],
  );
});

test('request and other work report only a task failure', () => {
  assert.deepEqual(
    classifyEvalExperienceFailure({
      work: 'request', outcome: 'failed', error_code: 'timeout',
      signals: { ...base, findings: 3, human_updates: 0 },
    }),
    ['task_failed:timeout'],
  );
});

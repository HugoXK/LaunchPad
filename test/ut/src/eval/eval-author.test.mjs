import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evalAuthorMessages,
  parseEvalAuthorOutput,
} from '../../../../dist/eval/author.js';

const allowed = [
  { path: 'SKILL.md', content: '---\nname: review-triage\ndescription: Review.\n---\n\nReport every defect.\n' },
  { path: 'notes/checklist.md', content: '- Read the diff.\n' },
];

const cluster = {
  key: 'review:reviewer:review_missed_human_activity',
  work: 'review',
  role: 'reviewer',
  signature: 'review_missed_human_activity',
  episodes: 7,
  repositories: 1,
  first_seen: '2026-01-01T00:00:00.000Z',
  last_seen: '2026-01-02T00:00:00.000Z',
  errors: {},
  arms: { control: 4, candidate: 3, none: 0 },
  skills: [{ id: 'console:repo-1:review-triage', revision: 1, episodes: 7 }],
  models: [{ model: 'local_config:pi@1.2.3', episodes: 7 }],
  examples: [{ experience_id: 'exp-1', task_id: 'task-1', subject_kind: 'pr', subject_number: 7, head_sha: 'a'.repeat(40), outcome: 'delivered', recorded_at: '2026-01-02T00:00:00.000Z' }],
};

function output(overrides = {}) {
  return JSON.stringify({
    rationale: 'Require a finding whenever a human raised a concern.',
    files: allowed.map(file => ({ path: file.path, content: file.content + '\n' })),
    ...overrides,
  });
}

test('the authoring prompt carries the cluster and current skill text only', () => {
  const messages = evalAuthorMessages(cluster, { id: 'console:repo-1:review-triage', version: 1, files: allowed }, 'Keep the front matter valid.');
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'system');
  assert.match(messages[0].content, /Return only one JSON object/);
  const input = JSON.parse(messages[1].content);
  assert.equal(input.cluster.signature, 'review_missed_human_activity');
  assert.equal(input.cluster.episodes, 7);
  assert.equal(input.skill.version, 1);
  assert.deepEqual(input.skill.files, allowed);
  assert.equal(input.operator_instructions, 'Keep the front matter valid.');
  assert.deepEqual(input.constraints.paths, ['SKILL.md', 'notes/checklist.md']);
});

test('a fenced JSON answer with every path is accepted', () => {
  const parsed = parseEvalAuthorOutput('```json\n' + output() + '\n```', allowed);
  assert.equal(parsed.rationale, 'Require a finding whenever a human raised a concern.');
  assert.deepEqual(parsed.files.map(file => file.path), ['SKILL.md', 'notes/checklist.md']);
  assert.equal(parsed.files[0].content, allowed[0].content + '\n');
});

test('a new or missing path is rejected', () => {
  const extra = JSON.parse(output());
  extra.files.push({ path: 'extra.md', content: 'x' });
  assert.throws(() => parseEvalAuthorOutput(JSON.stringify(extra), allowed), /eval_author_paths_changed/);

  const missing = JSON.parse(output());
  missing.files.pop();
  assert.throws(() => parseEvalAuthorOutput(JSON.stringify(missing), allowed), /eval_author_paths_changed/);
});

test('a duplicate path is rejected', () => {
  const duplicate = JSON.parse(output());
  duplicate.files[1] = { path: 'SKILL.md', content: 'other' };
  assert.throws(() => parseEvalAuthorOutput(JSON.stringify(duplicate), allowed), /eval_author_paths_changed|eval_author_duplicate_path/);
});

test('a no-op rewrite is reported as unchanged', () => {
  const same = { rationale: 'No real change.', files: allowed };
  const parsed = parseEvalAuthorOutput(JSON.stringify(same), allowed);
  assert.equal(parsed.changed, false);
  assert.deepEqual(parsed.files, allowed);
});

test('NUL bytes, oversized files and unknown fields are rejected', () => {
  const nul = JSON.parse(output());
  nul.files[0].content = 'bad\0content';
  assert.throws(() => parseEvalAuthorOutput(JSON.stringify(nul), allowed), /eval_author_invalid_content/);

  const extra = JSON.parse(output());
  extra.files[0].extra = true;
  assert.throws(() => parseEvalAuthorOutput(JSON.stringify(extra), allowed), /eval_author_unknown_field/);

  const blank = JSON.parse(output());
  blank.rationale = '   ';
  assert.throws(() => parseEvalAuthorOutput(JSON.stringify(blank), allowed), /eval_author_invalid_rationale/);
});

test('malformed and empty completions are rejected', () => {
  assert.throws(() => parseEvalAuthorOutput('', allowed), /eval_author_empty_response/);
  assert.throws(() => parseEvalAuthorOutput('not json', allowed), /eval_author_invalid_json/);
  assert.throws(() => parseEvalAuthorOutput('[]', allowed), /eval_author_invalid_output/);
});

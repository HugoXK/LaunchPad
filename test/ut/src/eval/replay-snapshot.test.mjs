import test from 'node:test';
import assert from 'node:assert/strict';
import { Redactor } from '../../../../dist/agent/common.js';
import {
  buildReplaySnapshot,
  replaySnapshotFingerprint,
  replayTargetFromContext,
  truncateUtf8,
} from '../../../../dist/eval/replay/snapshot.js';
import { redactReplayText } from '../../../../dist/eval/replay/redact.js';

const identity = value => value;
const HEAD = 'a'.repeat(40);

test('snapshot normalization keeps rename, binary and removal metadata', () => {
  const built = buildReplaySnapshot([
    { filename: 'src/new.ts', previous_filename: 'src/old.ts', status: 'renamed', additions: 0, deletions: 0, changes: 0 },
    { filename: 'assets/logo.png', status: 'modified', additions: 0, deletions: 0, changes: 0 },
    { filename: 'src/gone.ts', status: 'removed', additions: 0, deletions: 3, changes: 3, patch: '-const x = 1;' },
  ], { redact: identity });
  assert.equal(built.truncated, false);
  assert.deepEqual(built.omitted_files, []);
  assert.deepEqual(built.files[0], {
    path: 'src/new.ts', previous_path: 'src/old.ts', status: 'renamed', additions: 0, deletions: 0, changes: 0,
    patch: null, patch_truncated: false, binary: false,
  });
  assert.equal(built.files[1].binary, true);
  assert.equal(built.files[1].patch, null);
  assert.equal(built.files[2].status, 'removed');
  assert.equal(built.files[2].patch, '-const x = 1;');
  assert.equal(built.files[2].binary, false);
  assert.deepEqual(built.stats, {
    file_count_total: 3, file_count_included: 3, additions: 0, deletions: 3, patch_bytes: 13,
    omitted_count: 0, binary_count: 1, renamed_count: 1, removed_count: 1,
  });
});

test('snapshot truncation records omitted files for file-count, per-file and total limits', () => {
  const byCount = buildReplaySnapshot([
    { filename: 'a.ts', status: 'modified', additions: 1, deletions: 0, patch: '+a' },
    { filename: 'b.ts', status: 'modified', additions: 1, deletions: 0, patch: '+b' },
    { filename: 'c.ts', status: 'modified', additions: 1, deletions: 0, patch: '+c' },
  ], { redact: identity, limits: { max_files: 2 } });
  assert.equal(byCount.files.length, 2);
  assert.equal(byCount.truncated, true);
  assert.deepEqual(byCount.omitted_files, ['c.ts']);
  assert.equal(byCount.stats.file_count_total, 3);
  assert.equal(byCount.stats.file_count_included, 2);
  assert.equal(byCount.stats.omitted_count, 1);

  const byFile = buildReplaySnapshot([
    { filename: 'big.ts', status: 'modified', additions: 1, deletions: 0, patch: '0123456789' },
  ], { redact: identity, limits: { max_patch_bytes_per_file: 8 } });
  assert.equal(byFile.truncated, true);
  assert.equal(byFile.files[0].patch, '01234567');
  assert.equal(byFile.files[0].patch_truncated, true);
  assert.deepEqual(byFile.omitted_files, ['big.ts']);
  assert.equal(byFile.stats.patch_bytes, 8);

  const byTotal = buildReplaySnapshot([
    { filename: 'one.ts', status: 'modified', additions: 1, deletions: 0, patch: '12345678' },
    { filename: 'two.ts', status: 'modified', additions: 1, deletions: 0, patch: 'abcdefgh' },
  ], { redact: identity, limits: { max_total_bytes: 10 } });
  assert.equal(byTotal.truncated, true);
  assert.equal(byTotal.files[0].patch, '12345678');
  assert.equal(byTotal.files[1].patch, 'ab');
  assert.equal(byTotal.files[1].patch_truncated, true);
  assert.deepEqual(byTotal.omitted_files, ['two.ts']);
  assert.equal(byTotal.stats.patch_bytes, 10);

  assert.equal(truncateUtf8('你好世界', 5), '你');
  assert.ok(Buffer.byteLength(truncateUtf8('你好世界', 5)) <= 5);
});

test('snapshot fingerprint is stable for identical content and changes with the diff', () => {
  const built = buildReplaySnapshot([
    { filename: 'a.ts', status: 'modified', additions: 1, deletions: 0, patch: '+a' },
  ], { redact: identity });
  const input = { repository_id: 'repo-1', pr_number: 12, head_sha: HEAD, files: built.files, omitted_files: built.omitted_files, truncated: built.truncated };
  assert.equal(replaySnapshotFingerprint(input), replaySnapshotFingerprint({ ...input, files: structuredClone(input.files) }));
  assert.notEqual(replaySnapshotFingerprint(input), replaySnapshotFingerprint({ ...input, truncated: true }));
});

test('redaction removes registered values and high-confidence credentials without corrupting ordinary code', () => {
  const redactor = new Redactor();
  redactor.add('supersecret-value');
  const source = [
    'const token = getToken();',
    'const password = process.env.PASSWORD;',
    'export const leaked = "supersecret-value";',
    'const gh = "ghp_abcdefghijklmnopqrstuvwxyz123456";',
    'const aws = "AKIAABCDEFGHIJKLMNOP";',
    'const header = "Authorization: Bearer abcdefgh12345678";',
    'const url = "https://user:pass@example.com/path";',
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu',
    '-----END RSA PRIVATE KEY-----',
  ].join('\n');
  const clean = redactReplayText(source, redactor);
  for (const secret of ['supersecret-value', 'ghp_abcdefghijklmnopqrstuvwxyz123456', 'AKIAABCDEFGHIJKLMNOP', 'abcdefgh12345678', 'user:pass', 'MIIBOgIBAAJBAKj34']) {
    assert.equal(clean.includes(secret), false, `secret leaked: ${secret}`);
  }
  assert.match(clean, /\[REDACTED\]/);
  assert.match(clean, /const token = getToken\(\);/);
  assert.match(clean, /const password = process\.env\.PASSWORD;/);
});

test('PR target extraction requires outcome context with repository, PR number and full head SHA', () => {
  const context = { kind: 'pr_outcome_eval', repository_id: 'repo-1', pr_number: 7, head_sha: HEAD };
  assert.deepEqual(replayTargetFromContext(context, 'repo-1'), { repository_id: 'repo-1', pr_number: 7, head_sha: HEAD });
  assert.equal(replayTargetFromContext({ ...context, head_sha: 'abc123' }, 'repo-1'), null);
  assert.equal(replayTargetFromContext({ ...context, repository_id: 'repo-2' }, 'repo-1'), null);
  assert.equal(replayTargetFromContext({ ...context, kind: 'other' }, 'repo-1'), null);
  assert.equal(replayTargetFromContext({ ...context, pr_number: 0 }, 'repo-1'), null);
});

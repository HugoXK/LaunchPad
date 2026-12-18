import { createHash } from 'node:crypto';
import { Redactor } from '../../agent/common.js';
import { TaskError } from '../../agent/common.js';
import { randomId, type Json } from '../../core/security.js';
import { GitHub } from '../../github/client.js';
import type { Row, Store } from '../../storage/database.js';
import { replayRedactor, redactReplayText } from './redact.js';
import {
  REPLAY_SNAPSHOT_LIMITS,
  type ReplayFile,
  type ReplayFileStatus,
  type ReplaySnapshot,
  type ReplaySnapshotLimits,
  type ReplaySnapshotStats,
} from './types.js';

export const REPLAY_HEAD_SHA = /^[0-9a-f]{40}$/;

export interface BuildSnapshotOptions {
  limits?: Partial<ReplaySnapshotLimits>;
  redact: (text: string) => string;
}

export interface BuiltReplaySnapshot {
  files: ReplayFile[];
  omitted_files: string[];
  truncated: boolean;
  stats: ReplaySnapshotStats;
}

const FILE_STATUSES: readonly ReplayFileStatus[] = ['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged', 'unknown'];

const statusOf = (value: unknown): ReplayFileStatus => {
  const status = typeof value === 'string' ? value.toLowerCase() : '';
  return (FILE_STATUSES as readonly string[]).includes(status) ? status as ReplayFileStatus : 'unknown';
};

const countOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

const utf8Bytes = (text: string): number => Buffer.byteLength(text, 'utf8');

/** Truncates to at most `maxBytes` UTF-8 bytes without splitting a code point. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (utf8Bytes(text) <= maxBytes) return text;
  let bytes = 0;
  let out = '';
  for (const ch of text) {
    const len = utf8Bytes(ch);
    if (bytes + len > maxBytes) break;
    out += ch;
    bytes += len;
  }
  return out;
}

/**
 * Normalizes a GitHub `GET /pulls/:n/files` page into a bounded, redacted snapshot. Files are kept
 * in API order. Files dropped by the file-count cap, and patches trimmed by the per-file or total
 * byte cap, are recorded in `omitted_files`; any such trim sets `truncated` so replay metrics can
 * exclude the task from main denominators while reporting coverage separately.
 */
export function buildReplaySnapshot(rawFiles: unknown[], options: BuildSnapshotOptions): BuiltReplaySnapshot {
  const limits: ReplaySnapshotLimits = { ...REPLAY_SNAPSHOT_LIMITS, ...options.limits };
  const total = rawFiles.length;
  const files: ReplayFile[] = [];
  const omitted: string[] = [];
  const omittedSet = new Set<string>();
  const omit = (path: string) => { if (!omittedSet.has(path)) { omittedSet.add(path); omitted.push(path); } };
  let truncated = false;
  let patchBytes = 0;
  const stats: ReplaySnapshotStats = {
    file_count_total: total, file_count_included: 0, additions: 0, deletions: 0,
    patch_bytes: 0, omitted_count: 0, binary_count: 0, renamed_count: 0, removed_count: 0,
  };

  for (let index = 0; index < rawFiles.length; index++) {
    const raw = rawFiles[index];
    const entry = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const rawPath = typeof entry.filename === 'string' && entry.filename.trim()
      ? entry.filename.trim()
      : typeof entry.path === 'string' && entry.path.trim() ? entry.path.trim() : `file-${index + 1}`;
    const path = options.redact(rawPath);
    if (index >= limits.max_files) {
      truncated = true;
      omit(path);
      continue;
    }
    const status = statusOf(entry.status);
    const rawPrevious = typeof entry.previous_filename === 'string' && entry.previous_filename.trim() ? entry.previous_filename.trim() : null;
    const previousPath = rawPrevious ? options.redact(rawPrevious) : null;
    const additions = countOf(entry.additions);
    const deletions = countOf(entry.deletions);
    const changes = countOf(entry.changes);
    const rawPatch = typeof entry.patch === 'string' ? entry.patch : null;
    const pureRename = status === 'renamed' && previousPath !== null && (additions ?? 0) === 0 && (deletions ?? 0) === 0;
    const binary = rawPatch === null && (additions ?? 0) === 0 && (deletions ?? 0) === 0 && !pureRename;
    let patch: string | null = null;
    let patchTruncated = false;
    if (rawPatch !== null) {
      // Redact before bounding so a secret split by the limiter can never survive as a prefix.
      const redacted = options.redact(rawPatch);
      let bounded = redacted;
      const redactedBytes = utf8Bytes(redacted);
      if (redactedBytes > limits.max_patch_bytes_per_file) {
        bounded = truncateUtf8(redacted, limits.max_patch_bytes_per_file);
        patchTruncated = true;
      }
      const remaining = limits.max_total_bytes - patchBytes;
      if (remaining <= 0) {
        bounded = '';
        patchTruncated = true;
      } else if (utf8Bytes(bounded) > remaining) {
        bounded = truncateUtf8(bounded, remaining);
        patchTruncated = true;
      }
      if (patchTruncated) {
        truncated = true;
        omit(path);
      }
      patchBytes += utf8Bytes(bounded);
      patch = bounded.length > 0 ? bounded : null;
      if (bounded.length === 0) patch = null;
    }
    const file: ReplayFile = {
      path, previous_path: previousPath, status, additions, deletions, changes,
      patch, patch_truncated: patchTruncated, binary,
    };
    files.push(file);
    stats.file_count_included++;
    stats.additions += additions ?? 0;
    stats.deletions += deletions ?? 0;
    if (binary) stats.binary_count++;
    if (status === 'renamed' || previousPath !== null) stats.renamed_count++;
    if (status === 'removed') stats.removed_count++;
  }
  stats.patch_bytes = patchBytes;
  stats.omitted_count = omitted.length;
  return { files, omitted_files: omitted, truncated, stats };
}

/** Stable content fingerprint of a snapshot: same repository/PR/head + same bounded files => same hash. */
export function replaySnapshotFingerprint(input: {
  repository_id: string;
  pr_number: number;
  head_sha: string;
  files: ReplayFile[];
  omitted_files: string[];
  truncated: boolean;
}): string {
  const payload = {
    repository_id: input.repository_id,
    pr_number: input.pr_number,
    head_sha: input.head_sha,
    files: input.files,
    omitted_files: input.omitted_files,
    truncated: input.truncated,
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export interface ReplayTargetInput {
  repository_id: string;
  pr_number: number;
  head_sha: string;
}

/** Validates the PR target carried in an outcome-mined eval task's pre-merge context. */
export function replayTargetFromContext(context: unknown, taskRepositoryId: string): ReplayTargetInput | null {
  if (!context || typeof context !== 'object' || Array.isArray(context)) return null;
  const value = context as Record<string, unknown>;
  if (value.kind !== undefined && value.kind !== 'pr_outcome_eval') return null;
  const repositoryId = typeof value.repository_id === 'string' ? value.repository_id.trim() : '';
  const prNumber = typeof value.pr_number === 'number' ? value.pr_number : Number(value.pr_number);
  const headSha = typeof value.head_sha === 'string' ? value.head_sha.trim().toLowerCase() : '';
  if (!repositoryId || repositoryId !== taskRepositoryId) return null;
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return null;
  if (!REPLAY_HEAD_SHA.test(headSha)) return null;
  return { repository_id: repositoryId, pr_number: prNumber, head_sha: headSha };
}

export type SnapshotResolution =
  | { status: 'ok'; snapshot: ReplaySnapshot }
  | { status: 'stale_pr'; actual_head_sha: string }
  | { status: 'ineligible'; reason: string }
  | { status: 'failed'; error: string };

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === 'string' && value) {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? value : new Date(ms).toISOString();
  }
  return new Date(0).toISOString();
}

const parseJson = <T>(value: unknown, fallback: T): T => {
  if (typeof value !== 'string') return (value ?? fallback) as T;
  try { return JSON.parse(value) as T; } catch { return fallback; }
};

export function toReplaySnapshot(row: Row): ReplaySnapshot {
  const stats = parseJson<ReplaySnapshotStats>(row.stats, {
    file_count_total: 0, file_count_included: 0, additions: 0, deletions: 0,
    patch_bytes: 0, omitted_count: 0, binary_count: 0, renamed_count: 0, removed_count: 0,
  });
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    pr_number: Number(row.pr_number),
    head_sha: String(row.head_sha),
    files: parseJson<ReplayFile[]>(row.files, []),
    omitted_files: parseJson<string[]>(row.omitted_files, []),
    truncated: row.truncated === true || Number(row.truncated) === 1,
    stats,
    fingerprint: String(row.fingerprint),
    fetched_at: iso(row.fetched_at),
  };
}

const ineligibleCodes = [
  'github_permission_', 'github_permissions_insufficient', 'github_credentials_missing', 'github_account_missing',
  'github_installation_', 'github_repository_scope_changed', 'github_repository_invalid', 'github_actor_invalid',
];

function classifyGithubError(error: unknown): SnapshotResolution {
  if (error instanceof TaskError) {
    if (ineligibleCodes.some(prefix => error.code.startsWith(prefix))) {
      return { status: 'ineligible', reason: error.code };
    }
    return { status: 'failed', error: error.code };
  }
  return { status: 'failed', error: 'github_request_failed' };
}

/**
 * Returns a cached snapshot for (repository, PR, head SHA), or fetches PR metadata and files from
 * GitHub, verifies the live head SHA matches the task's recorded pre-merge head, and persists one
 * redacted bounded snapshot. A head mismatch is `stale_pr`; permission/missing-field failures are
 * `ineligible`; all other GitHub failures are per-task `failed`.
 */
export async function resolveReplaySnapshot(
  store: Store,
  target: { repository_id: string; pr_number: number; head_sha: string },
  options: { githubUrl?: string; limits?: Partial<ReplaySnapshotLimits> } = {},
): Promise<SnapshotResolution> {
  const repositoryId = String(target.repository_id || '').trim();
  const prNumber = Number(target.pr_number);
  const expectedHead = String(target.head_sha || '').trim().toLowerCase();
  if (!repositoryId || !Number.isSafeInteger(prNumber) || prNumber <= 0 || !REPLAY_HEAD_SHA.test(expectedHead)) {
    return { status: 'ineligible', reason: 'missing_pr_context' };
  }

  const cached = await store.pg.sql`SELECT * FROM eval_pr_snapshots
    WHERE repository_id=${repositoryId} AND pr_number=${prNumber} AND head_sha=${expectedHead}`;
  if (cached[0]) return { status: 'ok', snapshot: toReplaySnapshot(cached[0] as Row) };

  const [repository] = await store.pg.sql`SELECT * FROM repositories WHERE id=${repositoryId}`;
  if (!repository) return { status: 'ineligible', reason: 'repository_not_found' };

  const github = new GitHub(store, repository as Row, new Redactor(), async () => {}, options.githubUrl);
  try {
    await github.connect(false, { pull_requests: 'read' }, { pull_requests: 'read' }, false);
  } catch (error) {
    return classifyGithubError(error);
  }

  let pull: Record<string, any>;
  try {
    pull = await github.request('GET', github.path(`/pulls/${prNumber}`)) as Record<string, any>;
  } catch (error) {
    return classifyGithubError(error);
  }
  const actualHead = typeof pull?.head?.sha === 'string' ? pull.head.sha.trim().toLowerCase() : '';
  if (!REPLAY_HEAD_SHA.test(actualHead)) return { status: 'ineligible', reason: 'missing_head_sha' };
  if (actualHead !== expectedHead) return { status: 'stale_pr', actual_head_sha: actualHead };

  let rawFiles: unknown[];
  try {
    const files = await github.pages(github.path(`/pulls/${prNumber}/files`));
    if (!Array.isArray(files)) return { status: 'ineligible', reason: 'invalid_files_response' };
    rawFiles = files;
  } catch (error) {
    return classifyGithubError(error);
  }

  const redactor = replayRedactor(store, repositoryId);
  const redact = (text: string): string => redactReplayText(text, redactor);
  const built = buildReplaySnapshot(rawFiles, { limits: options.limits, redact });
  const fingerprint = replaySnapshotFingerprint({
    repository_id: repositoryId, pr_number: prNumber, head_sha: expectedHead,
    files: built.files, omitted_files: built.omitted_files, truncated: built.truncated,
  });
  const id = randomId();
  const fetchedAt = new Date().toISOString();
  await store.pg.sql`INSERT INTO eval_pr_snapshots
    (id, repository_id, pr_number, head_sha, files, omitted_files, truncated, stats, fingerprint, fetched_at)
    VALUES (${id}, ${repositoryId}, ${prNumber}, ${expectedHead}, ${JSON.stringify(built.files)}::jsonb,
      ${JSON.stringify(built.omitted_files)}::jsonb, ${built.truncated}, ${JSON.stringify(built.stats)}::jsonb,
      ${fingerprint}, ${fetchedAt})
    ON CONFLICT (repository_id, pr_number, head_sha) DO NOTHING`;
  const [row] = await store.pg.sql`SELECT * FROM eval_pr_snapshots
    WHERE repository_id=${repositoryId} AND pr_number=${prNumber} AND head_sha=${expectedHead}`;
  return { status: 'ok', snapshot: toReplaySnapshot(row as Row) };
}

export function replaySnapshotView(snapshot: ReplaySnapshot): Json {
  return snapshot as unknown as Json;
}

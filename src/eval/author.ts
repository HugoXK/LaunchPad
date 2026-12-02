import { createHash } from 'node:crypto';
import type { Row, Store } from '../storage/database.js';
import { fail, fields, HttpError, randomId } from '../core/security.js';
import { registeredRedactor } from '../core/redaction.js';
import { requestModel, type AgentModel } from '../agent/gateway.js';
import { TaskError } from '../agent/common.js';
import { openModel, selectedModel, visibleModel } from '../agent/model.js';
import { SKILL_MAX_FILE_BYTES, SKILL_MAX_TOTAL_BYTES, updateConsoleSkill } from '../roles/skill-library.js';
import { createEvalCohort, type EvalCohortView } from './cohort.js';
import { diagnoseEvalExperiences, type EvalDiagnosisCluster } from './diagnose.js';
import type { EvalAuthoringStatus, EvalExperienceWork } from './storage.js';

const nowIso = () => new Date().toISOString();

/** A skill larger than this is not sent to a model: the authoring contract is a rewrite, not a bulk migration. */
export const EVAL_AUTHOR_MAX_INPUT_BYTES = 48 * 1024;
export const EVAL_AUTHOR_RATIONALE_MAX = 4_000;
export const EVAL_AUTHOR_INSTRUCTIONS_MAX = 2_000;

export interface EvalAuthorMessage {
  role: 'system' | 'user';
  content: string;
}

export interface EvalAuthoredFile {
  path: string;
  content: string;
}

export interface EvalAuthorProposal {
  rationale: string;
  files: EvalAuthoredFile[];
  /** False when every file matches the parent byte for byte; an unchanged rewrite is a no-op, not a failure. */
  changed: boolean;
}

export interface EvalAuthoringRunView {
  id: string;
  repository_id: string;
  skill_id: string;
  work: EvalExperienceWork;
  role: string;
  signature: string | null;
  cluster_key: string;
  /** The cluster snapshot used for this run: episodes, errors, arms and example references. */
  evidence: Record<string, unknown>;
  parent_version: number;
  candidate_version: number | null;
  status: EvalAuthoringStatus;
  model_id: string | null;
  model_name: string | null;
  rationale: string | null;
  files: { path: string; sha256: string; bytes: number }[];
  error_code: string | null;
  cohort_id: string | null;
  created_at: string;
  created_by: string | null;
}

export interface EvalAuthorInput {
  repository_id: unknown;
  skill_id: unknown;
  work: unknown;
  role: unknown;
  signature?: unknown;
  cluster_key?: unknown;
  instructions?: unknown;
  start_cohort?: unknown;
  traffic_bps?: unknown;
  cohort_name?: unknown;
}

export interface EvalAuthorDeps {
  /** Injected in tests; production uses the control-plane model gateway. */
  complete?: (messages: EvalAuthorMessage[], context: EvalAuthorCompletionContext) => Promise<string | { text: string; model_id: string | null; model_name: string | null }>;
}

export interface EvalAuthorCompletionContext {
  store: Store;
  repositoryId: string;
  role: string;
  modelId: string | null;
}

const WORK_TYPES: EvalExperienceWork[] = ['review', 'development', 'request', 'other'];
const SIGNATURE_PATTERN = /^[A-Za-z0-9_:.{}-]{1,240}$/;
const ROLE_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function requiredText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) fail(400, 'eval_invalid_' + field, field);
  return (value as string).trim();
}

function optionalText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) fail(400, 'eval_invalid_' + field, field);
  return (value as string).trim() || null;
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string') return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

interface StoredFile extends EvalAuthoredFile {
  encoding?: 'utf8' | 'base64';
  executable?: boolean;
}

function currentFiles(store: Store, skillId: string, version: number): StoredFile[] {
  const row = store.get('SELECT files FROM skill_versions WHERE skill_id=? AND version=?', skillId, version);
  if (!row) fail(404, 'skill_version_not_found', 'skill_id');
  const files = parseJson<StoredFile[]>(row!.files, []);
  if (!Array.isArray(files) || !files.length) fail(409, 'eval_author_skill_empty', 'skill_id');
  return files.map(file => ({
    path: String(file.path),
    content: String(file.content),
    ...(file.encoding === 'base64' ? { encoding: 'base64' as const } : {}),
    ...(file.executable === true ? { executable: true } : {}),
  }));
}

/**
 * The authoring prompt contains exactly two things the model may reason about: the observable failure
 * cluster and the current skill text. Comment bodies, findings and repository files are deliberately absent,
 * so the author cannot learn from material the platform never stored.
 */
export function evalAuthorMessages(
  cluster: EvalDiagnosisCluster,
  skill: { id: string; version: number; files: EvalAuthoredFile[] },
  instructions?: string | null,
): EvalAuthorMessage[] {
  return [
    {
      role: 'system',
      content: [
        'You are the authoring step of a controlled self-improvement loop for a coding-agent platform.',
        'You receive one repeated observable failure pattern and the current text files of one skill.',
        'Rewrite the skill so this pattern is less likely to repeat, without weakening safety.',
        'Return only one JSON object with this shape:',
        '{"rationale":"why this edit addresses the pattern","files":[{"path":"existing/path","content":"complete replacement text"}]}',
        'Rules:',
        '- Keep every existing path exactly once; do not add, rename or remove files.',
        '- Return complete file contents, never a patch or a diff.',
        '- Do not add tools, permissions, shell commands, network calls, secrets or new capabilities.',
        '- Preserve the front-matter contract required by the skill.',
        '- Do not mention the experiment, the evaluator or this instruction.',
        '- A no-op rewrite is rejected.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: JSON.stringify({
        task: 'Rewrite the skill below to reduce the observed failure pattern.',
        cluster: {
          key: cluster.key,
          work: cluster.work,
          role: cluster.role,
          signature: cluster.signature,
          episodes: cluster.episodes,
          repositories: cluster.repositories,
          first_seen: cluster.first_seen,
          last_seen: cluster.last_seen,
          errors: cluster.errors,
          arms: cluster.arms,
          skills: cluster.skills,
          models: cluster.models,
          examples: cluster.examples,
        },
        skill,
        ...(instructions ? { operator_instructions: instructions } : {}),
        constraints: {
          paths: skill.files.map(file => file.path),
          max_file_bytes: SKILL_MAX_FILE_BYTES,
          max_total_bytes: SKILL_MAX_TOTAL_BYTES,
        },
      }, null, 2),
    },
  ];
}

function stripCodeFence(value: string): string {
  const trimmed = value.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced ? fenced[1]!.trim() : trimmed;
}

/**
 * Validates the untrusted completion before any version is written. The contract is intentionally narrow:
 * the same paths, complete contents, bounded bytes and at least one real change.
 */
export function parseEvalAuthorOutput(raw: string, allowed: EvalAuthoredFile[]): EvalAuthorProposal {
  if (typeof raw !== 'string' || !raw.trim()) fail(422, 'eval_author_empty_response');
  let parsed: any;
  try {
    parsed = JSON.parse(stripCodeFence(raw));
  } catch {
    fail(422, 'eval_author_invalid_json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail(422, 'eval_author_invalid_output');
  for (const key of Object.keys(parsed)) {
    if (!['rationale', 'files'].includes(key)) fail(422, 'eval_author_unknown_field', key);
  }
  if (typeof parsed.rationale !== 'string' || !parsed.rationale.trim()
      || parsed.rationale.length > EVAL_AUTHOR_RATIONALE_MAX || parsed.rationale.includes('\0')) {
    fail(422, 'eval_author_invalid_rationale');
  }
  if (!Array.isArray(parsed.files) || !parsed.files.length) fail(422, 'eval_author_invalid_files');

  const byPath = new Map(allowed.map(file => [file.path, file.content]));
  const seen = new Set<string>();
  const files: EvalAuthoredFile[] = [];
  for (const item of parsed.files) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail(422, 'eval_author_invalid_file');
    const keys = Object.keys(item);
    if (keys.some(key => !['path', 'content'].includes(key))) fail(422, 'eval_author_unknown_field', 'files');
    if (typeof item.path !== 'string' || !byPath.has(item.path)) fail(422, 'eval_author_paths_changed', item.path);
    if (seen.has(item.path)) fail(422, 'eval_author_duplicate_path', item.path);
    if (typeof item.content !== 'string' || item.content.includes('\0')) fail(422, 'eval_author_invalid_content', item.path);
    if (Buffer.byteLength(item.content) > SKILL_MAX_FILE_BYTES) fail(422, 'eval_author_file_too_large', item.path);
    seen.add(item.path);
    files.push({ path: item.path, content: item.content });
  }
  if (seen.size !== byPath.size) fail(422, 'eval_author_paths_changed');
  files.sort((a, b) => allowed.findIndex(file => file.path === a.path) - allowed.findIndex(file => file.path === b.path));
  const totalBytes = files.reduce((sum, file) => sum + Buffer.byteLength(file.content), 0);
  if (totalBytes > SKILL_MAX_TOTAL_BYTES) fail(422, 'eval_author_total_too_large');
  const changed = files.some(file => file.content !== byPath.get(file.path));
  return { rationale: parsed.rationale.trim(), files, changed };
}

/**
 * The production completion goes through the same gateway as every other model call: the key stays in the
 * control plane, the request lands in the model ledger, and the response is a single text completion.
 */
async function completeEvalAuthor(
  messages: EvalAuthorMessage[],
  context: EvalAuthorCompletionContext,
): Promise<{ text: string; model_id: string; model_name: string }> {
  const { store, repositoryId, role, modelId } = context;
  let model: AgentModel;
  if (modelId) {
    const row = visibleModel(store, repositoryId, modelId);
    if (!row) fail(404, 'model_not_found', 'model_id');
    model = openModel(store, row!);
  } else {
    model = selectedModel(store, repositoryId, role);
  }
  // A synthetic task carries the project so usage is billed there without inventing a task the engine would pick up.
  const task = { id: null, repository_id: repositoryId, kind: 'eval.author', role_id: role, active_role: role };
  const { value } = await requestModel({
    store,
    task,
    model,
    redactor: registeredRedactor(store),
    body: {
      messages,
      temperature: 0.2,
    },
    requestId: randomId(),
    maxOutputTokens: 16_000,
    persistSnapshots: false,
    guard: async () => {},
  });
  const content = value?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) fail(502, 'eval_author_empty_response');
  return { text: content, model_id: model.id, model_name: model.model };
}

export function toEvalAuthoringRunView(row: Row): EvalAuthoringRunView {
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    skill_id: String(row.skill_id),
    work: String(row.work) as EvalExperienceWork,
    role: String(row.role),
    signature: row.signature == null ? null : String(row.signature),
    cluster_key: String(row.cluster_key),
    evidence: parseJson(row.evidence, {}) as Record<string, unknown>,
    parent_version: Number(row.parent_version),
    candidate_version: row.candidate_version == null ? null : Number(row.candidate_version),
    status: String(row.status) as EvalAuthoringStatus,
    model_id: row.model_id == null ? null : String(row.model_id),
    model_name: row.model_name == null ? null : String(row.model_name),
    rationale: row.rationale == null ? null : String(row.rationale),
    files: parseJson(row.files, []) as EvalAuthoringRunView['files'],
    error_code: row.error_code == null ? null : String(row.error_code),
    cohort_id: row.cohort_id == null ? null : String(row.cohort_id),
    created_at: String(row.created_at),
    created_by: row.created_by == null ? null : String(row.created_by),
  };
}

function findCluster(
  store: Store,
  repositoryId: string,
  work: EvalExperienceWork,
  role: string,
  clusterKey: string | null,
  signature: string | null,
): EvalDiagnosisCluster {
  const report = diagnoseEvalExperiences(store, { repositoryId, work, role, minCount: 1, limit: 1_000 });
  const found = clusterKey
    ? report.clusters.filter(cluster => cluster.key === clusterKey)
    : report.clusters.filter(cluster => cluster.signature === signature);
  if (!found.length) fail(404, 'eval_author_cluster_not_found', 'cluster_key', { cluster_key: clusterKey, signature });
  return found.sort((a, b) => b.episodes - a.episodes)[0]!;
}

function fileSummaries(files: EvalAuthoredFile[]): { path: string; sha256: string; bytes: number }[] {
  return files.map(file => ({ path: file.path, sha256: sha256(file.content), bytes: Buffer.byteLength(file.content) }));
}

/** Stable failure code for a run row or a loop skip, so both views agree on what went wrong. */
export function evalAuthorErrorCode(error: unknown): string {
  if (error instanceof HttpError) return error.code;
  if (error instanceof TaskError) return error.code;
  return 'eval_author_failed';
}

/**
 * Turns one failure cluster into one immutable skill version. The run row is written before the model call so
 * a failure is auditable, and the version plus an optional cohort are written in one transaction so a cohort
 * rejection cannot leave a half-applied candidate behind.
 */
export async function authorEvalCandidate(
  store: Store,
  input: EvalAuthorInput,
  actor: string,
  deps: EvalAuthorDeps = {},
): Promise<{ run: EvalAuthoringRunView; cohort: EvalCohortView | null }> {
  fields(input as unknown as Record<string, unknown>, [
    'repository_id', 'skill_id', 'work', 'role', 'signature', 'cluster_key',
    'instructions', 'start_cohort', 'traffic_bps', 'cohort_name',
  ]);
  const repositoryId = requiredText(input.repository_id, 'repository_id', 120);
  if (!store.get('SELECT 1 FROM repositories WHERE id=?', repositoryId)) fail(404, 'repository_not_found', 'repository_id');
  const skillId = requiredText(input.skill_id, 'skill_id', 120);
  const skill = store.get('SELECT id,origin,latest_version FROM skills WHERE id=? AND repository_id=?', skillId, repositoryId);
  if (!skill) fail(404, 'skill_not_found', 'skill_id');
  if (String(skill!.origin) !== 'console') fail(403, 'skill_read_only', 'skill_id', { origin: String(skill!.origin) });
  const work = requiredText(input.work, 'work', 40) as EvalExperienceWork;
  if (!WORK_TYPES.includes(work)) fail(400, 'eval_invalid_work', 'work');
  const role = requiredText(input.role, 'role', 32);
  if (!ROLE_PATTERN.test(role)) fail(400, 'eval_invalid_role', 'role');
  const signature = optionalText(input.signature, 'signature', 240);
  if (signature && !SIGNATURE_PATTERN.test(signature)) fail(400, 'eval_invalid_signature', 'signature');
  const clusterKey = optionalText(input.cluster_key, 'cluster_key', 240);
  if (clusterKey && !SIGNATURE_PATTERN.test(clusterKey)) fail(400, 'eval_invalid_cluster_key', 'cluster_key');
  if (!signature && !clusterKey) fail(400, 'eval_author_cluster_required', 'cluster_key');
  const instructions = optionalText(input.instructions, 'instructions', EVAL_AUTHOR_INSTRUCTIONS_MAX);
  const startCohort = input.start_cohort === true;
  const traffic = input.traffic_bps === undefined ? 500 : Number(input.traffic_bps);
  if (!Number.isSafeInteger(traffic) || traffic < 1 || traffic > 5_000) fail(400, 'eval_invalid_traffic_bps', 'traffic_bps');
  const parentVersion = Number(skill!.latest_version);
  const files = currentFiles(store, skillId, parentVersion);
  if (files.some(file => file.encoding === 'base64')) fail(422, 'eval_author_binary_skill', 'skill_id');
  const inputBytes = files.reduce((sum, file) => sum + Buffer.byteLength(file.content), 0);
  if (inputBytes > EVAL_AUTHOR_MAX_INPUT_BYTES) fail(413, 'eval_author_skill_too_large', 'skill_id', { bytes: inputBytes, max: EVAL_AUTHOR_MAX_INPUT_BYTES });

  const cluster = findCluster(store, repositoryId, work, role, clusterKey, signature);
  const messages = evalAuthorMessages(cluster, { id: skillId, version: parentVersion, files }, instructions);
  const cohortName = optionalText(input.cohort_name, 'cohort_name', 120) ?? `authored:${cluster.signature}`.slice(0, 120);

  const runId = randomId();
  const now = nowIso();
  store.run(
    `INSERT INTO eval_authoring_runs(id,repository_id,skill_id,work,role,signature,cluster_key,evidence,parent_version,status,created_at,created_by)
     VALUES(?,?,?,?,?,?,?,?,?,'running',?,?)`,
    runId, repositoryId, skillId, work, role, signature ?? cluster.signature, cluster.key, JSON.stringify(cluster), parentVersion, now, actor,
  );
  const markFailed = (code: string) => store.run(
    "UPDATE eval_authoring_runs SET status='failed',error_code=? WHERE id=? AND status='running'", code, runId,
  );

  let raw: string;
  let modelId: string | null = null;
  let modelName: string | null = null;
  try {
    const completed = deps.complete
      ? await deps.complete(messages, { store, repositoryId, role, modelId: null })
      : await completeEvalAuthor(messages, { store, repositoryId, role, modelId: null });
    raw = typeof completed === 'string' ? completed : completed.text;
    if (typeof completed !== 'string') {
      modelId = completed.model_id;
      modelName = completed.model_name;
    }
  } catch (error) {
    markFailed(evalAuthorErrorCode(error));
    throw error;
  }
  store.run('UPDATE eval_authoring_runs SET model_id=?,model_name=? WHERE id=?', modelId, modelName, runId);

  let proposal: EvalAuthorProposal;
  try {
    proposal = parseEvalAuthorOutput(raw, files);
  } catch (error) {
    markFailed(evalAuthorErrorCode(error));
    throw error;
  }

  if (!proposal.changed) {
    store.run(
      "UPDATE eval_authoring_runs SET status='no_change',rationale=?,files=? WHERE id=? AND status='running'",
      proposal.rationale, JSON.stringify(fileSummaries(proposal.files)), runId,
    );
    return {
      run: toEvalAuthoringRunView(store.get('SELECT * FROM eval_authoring_runs WHERE id=?', runId)!),
      cohort: null,
    };
  }

  let updated: { cohort: EvalCohortView | null };
  try {
    updated = store.transaction(() => {
      const saved = updateConsoleSkill(store, repositoryId, skillId, {
        expected_version: parentVersion,
        files: proposal.files.map(file => {
          const previous = files.find(item => item.path === file.path);
          return {
            path: file.path,
            content: file.content,
            ...(previous?.encoding ? { encoding: previous.encoding } : {}),
            ...(previous?.executable ? { executable: true } : {}),
          };
        }),
      }, actor);
      if (!saved.created) {
        store.run(
          "UPDATE eval_authoring_runs SET status='no_change',rationale=?,files=? WHERE id=? AND status='running'",
          proposal.rationale, JSON.stringify(fileSummaries(proposal.files)), runId,
        );
        return { cohort: null };
      }
      let cohort: EvalCohortView | null = null;
      if (startCohort) {
        cohort = createEvalCohort(store, {
          repository_id: repositoryId,
          name: cohortName,
          work,
          role,
          skill_id: skillId,
          control_version: parentVersion,
          candidate_version: saved.version.version,
          traffic_bps: traffic,
          rationale: proposal.rationale,
        }, actor);
      }
      store.run(
        "UPDATE eval_authoring_runs SET status='succeeded',candidate_version=?,model_id=?,model_name=?,rationale=?,files=?,cohort_id=? WHERE id=? AND status='running'",
        saved.version.version, modelId, modelName, proposal.rationale, JSON.stringify(fileSummaries(proposal.files)), cohort?.id ?? null, runId,
      );
      return { cohort };
    });
  } catch (error) {
    markFailed(evalAuthorErrorCode(error));
    throw error;
  }

  return {
    run: toEvalAuthoringRunView(store.get('SELECT * FROM eval_authoring_runs WHERE id=?', runId)!),
    cohort: updated.cohort,
  };
}

export function getEvalAuthoringRun(store: Store, id: string): EvalAuthoringRunView {
  const row = store.get('SELECT * FROM eval_authoring_runs WHERE id=?', id);
  if (!row) fail(404, 'eval_authoring_run_not_found', 'id');
  return toEvalAuthoringRunView(row!);
}

export function listEvalAuthoringRuns(
  store: Store,
  options: { repositoryId?: string; skillId?: string; status?: string; offset?: number; limit?: number } = {},
): { runs: EvalAuthoringRunView[]; total: number; next_offset: number | null } {
  const clauses: string[] = [];
  const args: string[] = [];
  if (options.repositoryId) { clauses.push('repository_id=?'); args.push(options.repositoryId); }
  if (options.skillId) { clauses.push('skill_id=?'); args.push(options.skillId); }
  if (options.status) { clauses.push('status=?'); args.push(options.status); }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const total = Number(store.get(`SELECT count(*) n FROM eval_authoring_runs ${where}`, ...args)?.n ?? 0);
  const runs = store.all(
    `SELECT * FROM eval_authoring_runs ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    ...args, limit, offset,
  ).map(toEvalAuthoringRunView);
  return { runs, total, next_offset: offset + runs.length < total ? offset + runs.length : null };
}

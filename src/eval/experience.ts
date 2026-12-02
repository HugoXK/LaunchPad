import type { Row, Store } from '../storage/database.js';
import { fail, randomId, type Json } from '../core/security.js';
import { dispatchUpdateData } from '../storage/dispatch-payloads.js';
import {
  EVAL_EXPERIENCE_OUTCOMES,
  EVAL_EXPERIENCE_TERMINAL_STATUSES,
  EVAL_EXPERIENCE_WORK,
  type EvalExperienceOutcome,
  type EvalExperienceWork,
} from './storage.js';

const nowIso = () => new Date().toISOString();

export interface EvalExperienceSkillRef {
  id: string;
  revision: number | null;
  content_hash: string | null;
}

/** One role run that contributed to the episode, as it was pinned when it ran. */
export interface EvalExperienceArtifactRun {
  run_id: string;
  role: string | null;
  role_revision: string | null;
  skills: EvalExperienceSkillRef[];
  harness: string | null;
  model: string | null;
}

/**
 * Artifact attribution of an episode. `role`/`model`/`harness` mirror the primary run for grouping and
 * indexing; `runs` keeps every role run so a later reviewer can tell which pinned artifacts actually
 * produced the outcome. A run without a `run_context` (older code) records `null`, never a guess.
 */
export interface EvalExperienceArtifacts {
  role: string | null;
  role_revision: string | null;
  skills: EvalExperienceSkillRef[];
  harness: string | null;
  model: string | null;
  policy_revision: string | null;
  runs: EvalExperienceArtifactRun[];
}

export interface EvalExperienceSignals {
  attempts: number;
  phase: string | null;
  error_code: string | null;
  /** Review episodes: what the reviewer produced and how people reacted. */
  findings?: number;
  inline_findings?: number;
  discussion_findings?: number;
  human_decisions?: number;
  resolved_comments?: number;
  human_updates?: number;
  human_comments?: number;
  human_reviews?: number;
  latest_human_update_at?: string | null;
  head_moves_after_review?: number;
  subject_closed?: boolean;
  subject_merged?: boolean;
  /** Whether `subject_merged` is observed (bot PRs) or merely unknown for this object. */
  subject_merge_known?: boolean;
  /** Development episodes: the pull request the task opened. */
  pr_number?: number | null;
  pr_state?: string | null;
  merged?: boolean;
  merged_known?: boolean;
  /** Request episodes: how many revision requests a human raised. */
  revision_requests?: number;
}

export interface EvalExperienceView {
  id: string;
  task_id: string;
  run_id: string | null;
  repository_id: string;
  work: EvalExperienceWork;
  role: string | null;
  model: string | null;
  harness: string | null;
  subject_kind: string | null;
  subject_number: number | null;
  head_sha: string | null;
  outcome: EvalExperienceOutcome;
  status: string;
  error_code: string | null;
  artifacts: EvalExperienceArtifacts;
  signals: EvalExperienceSignals;
  evidence: string[];
  started_at: string | null;
  ended_at: string | null;
  recorded_at: string;
}

export interface EvalExperienceSummary {
  total: number;
  from: string | null;
  to: string | null;
  by_outcome: Record<string, number>;
  by_work: Record<string, number>;
  by_role: { role: string | null; total: number; delivered: number; failed: number }[];
  by_error: { error_code: string; total: number }[];
  by_model: { model: string | null; total: number; delivered: number; failed: number }[];
}

function jsonObject(value: unknown): Record<string, any> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, any>;
  if (typeof value !== 'string' || !value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function jsonArray(value: unknown): unknown[] {
  if (typeof value !== 'string' || !value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Whether an episode is over, so its outcome is evidence rather than a moving target. */
export function isEvalExperienceTerminal(status: string): boolean {
  return (EVAL_EXPERIENCE_TERMINAL_STATUSES as readonly string[]).includes(status);
}

export function evalExperienceOutcome(status: string): EvalExperienceOutcome {
  if (status === 'pr_opened') return 'pr_opened';
  if (status === 'succeeded' || status === 'completed') return 'delivered';
  if (status === 'failed') return 'failed';
  if (status === 'cancelled') return 'cancelled';
  if (status === 'superseded') return 'superseded';
  return 'open';
}

/**
 * Maps a task kind (and its contract endpoint) onto the delivery it produced. The platform has older
 * kinds and the generic `task.request`; the contract endpoint is what tells a review from a development.
 */
export function evalExperienceWork(kind: string, endpoint?: string | null): EvalExperienceWork {
  if (kind.startsWith('review.')) return 'review';
  if (kind.startsWith('development.') || kind === 'task.development') return 'development';
  if (kind === 'workflow.pr' || kind === 'workflow.issue') return 'request';
  if (endpoint === 'review') return 'review';
  if (endpoint === 'reviewable_pull_request') return 'development';
  if (endpoint === 'report') return 'request';
  if (kind === 'task.request') return 'request';
  return 'other';
}

/**
 * The run an episode is attributed to: its most recent non-manager role run, else its most recent role
 * run, else its most recent run. Manager runs coordinate; the deliverable's artifacts belong to the
 * worker that produced it. `runs` must be ordered oldest to newest.
 */
export function pickEvalExperienceRun<T extends { role?: unknown }>(runs: T[]): T | null {
  if (!runs.length) return null;
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const run = runs[index]!;
    if (typeof run.role === 'string' && run.role && run.role !== 'manager') return run;
  }
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const run = runs[index]!;
    if (typeof run.role === 'string' && run.role) return run;
  }
  return runs[runs.length - 1]!;
}

/** `id@revision:content_hash`, as `buildRunContext` pins a skill bundle. */
export function parseEvalSkillRef(value: unknown): EvalExperienceSkillRef | null {
  if (typeof value !== 'string') return null;
  const match = /^(.*)@(\d+):([A-Za-z0-9]+)$/.exec(value);
  if (!match) return null;
  return { id: match[1]!, revision: Number(match[2]), content_hash: match[3]! };
}

function artifactRun(run: Row): EvalExperienceArtifactRun {
  const context = jsonObject(run.run_context);
  const skills = Array.isArray(context.skill_revisions)
    ? (context.skill_revisions as unknown[]).map(parseEvalSkillRef).filter((item): item is EvalExperienceSkillRef => item !== null)
    : [];
  const role = run.role == null ? null : String(run.role);
  const harness = typeof context.harness_revision === 'string'
    ? context.harness_revision
    : run.harness == null ? null : `${String(run.harness)}@${String(run.harness_version ?? 'unknown')}`;
  return {
    run_id: String(run.id),
    role,
    role_revision: typeof context.role_revision === 'string' ? context.role_revision : (run.role_version == null ? null : String(run.role_version)),
    skills,
    harness,
    model: typeof context.model_revision === 'string' ? context.model_revision : null,
  };
}

export function buildEvalExperienceArtifacts(runs: Row[]): EvalExperienceArtifacts {
  const primary = pickEvalExperienceRun(runs);
  const attributed = runs.filter(run => run.role != null).slice(-20).map(artifactRun);
  const primaryArtifact = primary ? artifactRun(primary) : null;
  const primaryContext = primary ? jsonObject(primary.run_context) : {};
  return {
    role: primaryArtifact?.role ?? null,
    role_revision: primaryArtifact?.role_revision ?? null,
    skills: primaryArtifact?.skills ?? [],
    harness: primaryArtifact?.harness ?? null,
    model: primaryArtifact?.model ?? null,
    policy_revision: typeof primaryContext.policy_revision === 'string' ? primaryContext.policy_revision : null,
    runs: attributed,
  };
}

function botLogin(store: Store, repositoryId: string): string | null {
  if (!store.hasTable('github_actors')) return null;
  const account = store.get('SELECT account_id FROM repositories WHERE id=?', repositoryId);
  if (!account?.account_id) return null;
  const row = store.get('SELECT login FROM github_actors WHERE account_id=?', account.account_id);
  return row?.login == null ? null : String(row.login).toLowerCase();
}

interface ReviewSignals extends EvalExperienceSignals {
  findings: number;
  inline_findings: number;
  discussion_findings: number;
  human_decisions: number;
  resolved_comments: number;
  human_updates: number;
  human_comments: number;
  human_reviews: number;
  latest_human_update_at: string | null;
  head_moves_after_review: number;
  subject_closed: boolean;
  subject_merged: boolean;
}

/**
 * Review evidence. Findings and resolved threads come from the reviewer's own recorded result; human
 * activity comes from `review_updates`, with the bot's own login excluded. Bodies are never copied into
 * the ledger: only counts, timestamps and references are kept.
 */
function reviewEvidence(
  store: Store,
  task: Row,
  options: { botLogin?: string | null } = {},
): { signals: ReviewSignals; reviewHistoryId: number | null; latestUpdateId: number | null } {
  const taskId = String(task.id);
  const repositoryId = String(task.repository_id);
  const headSha = task.head_sha == null ? null : String(task.head_sha);
  // A generic `task.request` review keeps its target in `input.target`; deriving the kind from `kind`
  // would treat every Issue review as a PR and read the wrong `review_objects` row.
  const resolved = resolveSubject(task);
  // The resolved number is authoritative: a target-only review has no `tasks.object_number`.
  const objectNumber = resolved.number;
  const subjectKind = resolved.kind === 'issue' ? 'issue' : resolved.kind === 'pull_request' ? 'pr'
    : String(task.kind).endsWith('.issue') ? 'issue' : 'pr';

  let findings = 0;
  let inlineFindings = 0;
  let discussionFindings = 0;
  let humanDecisions = 0;
  let resolvedComments = 0;
  let reviewHistoryId: number | null = null;
  let reviewedHeads: string[] = [];
  for (const row of store.all("SELECT id,data FROM task_history WHERE task_id=? AND type='role_result' ORDER BY id DESC LIMIT 50", taskId)) {
    const data = jsonObject(row.data);
    const result = data.result && typeof data.result === 'object' ? data.result as Record<string, any> : null;
    if (!result || !Array.isArray(result.findings)) continue;
    const published = result.published && typeof result.published === 'object' ? result.published as Record<string, any> : result;
    const heads = Array.isArray(published.reviewed_heads) ? published.reviewed_heads.map(String) : [];
    if (typeof published.reviewed_sha === 'string' && !heads.includes(published.reviewed_sha)) heads.push(published.reviewed_sha);
    reviewedHeads = heads;
    findings = result.findings.length;
    for (const finding of result.findings as unknown[]) {
      const item = finding && typeof finding === 'object' ? finding as Record<string, any> : {};
      if (item.format === 'inline') inlineFindings += 1;
      else discussionFindings += 1;
      if (item.requires_human_decision === true) humanDecisions += 1;
    }
    resolvedComments = Array.isArray(result.resolved_comments) ? result.resolved_comments.length : 0;
    reviewHistoryId = Number(row.id);
    break;
  }

  const login = options.botLogin === undefined ? botLogin(store, repositoryId) : (options.botLogin ? String(options.botLogin).toLowerCase() : null);
  let humanUpdates = 0;
  let humanComments = 0;
  let humanReviews = 0;
  let latestHumanUpdateAt: string | null = null;
  let headMoves = 0;
  let latestUpdateId: number | null = null;
  for (const row of store.all('SELECT id,data FROM review_updates WHERE task_id=? ORDER BY id', taskId)) {
    // Bodies over 2 KiB are stored as a trajectory blob (`$reviewBody`) and merged dispatches keep their
    // payload in a reference; a plain JSON.parse would see neither and drop large human activity.
    const data = jsonObject(dispatchUpdateData(store, row.data, () => null));
    const comment = data.comment && typeof data.comment === 'object' ? data.comment : null;
    const review = data.review && typeof data.review === 'object' ? data.review : null;
    const actor = String(comment?.user?.login ?? review?.user?.login ?? data.actor ?? '').toLowerCase() || null;
    const at = data.at ?? comment?.created_at ?? review?.submitted_at ?? null;
    // Coordination traffic from the platform (`role:manager`, `system`) is not human attention, and only
    // comments/reviews are human events — a label or assignment change is not.
    const coordinated = actor?.startsWith('role:') === true || actor === 'system';
    const human = Boolean(actor) && actor !== login && !coordinated && Boolean(comment || review);
    if (human) {
      humanUpdates += 1;
      if (comment) humanComments += 1;
      if (review) humanReviews += 1;
      if (typeof at === 'string' && (latestHumanUpdateAt === null || at > latestHumanUpdateAt)) latestHumanUpdateAt = at;
    }
    // The platform writes both shapes: the push webhook carries `after`, a joined review task carries
    // `current_head`. A move counts only when it lands on a head the review did not already cover.
    const moved = data.reason === 'pushed' ? data.after
      : data.reason === 'pull_request_head_changed' ? data.current_head : null;
    const covered = reviewedHeads.length ? reviewedHeads : [headSha].filter((head): head is string => typeof head === 'string');
    if (typeof moved === 'string' && !covered.includes(moved)) headMoves += 1;
    latestUpdateId = Number(row.id);
  }

  const closed = store.hasTable('review_objects') && objectNumber != null
    ? store.get('SELECT closed_at FROM review_objects WHERE repository_id=? AND kind=? AND object_number=?', repositoryId, 'review.' + subjectKind, objectNumber)
    : undefined;
  const botPr = subjectKind === 'pr' && objectNumber != null && store.hasTable('bot_pr_states')
    ? store.get('SELECT merged FROM bot_pr_states WHERE repository_id=? AND number=?', repositoryId, objectNumber)
    : undefined;

  return {
    signals: {
      attempts: Number(task.attempt ?? 0),
      phase: task.phase == null ? null : String(task.phase),
      error_code: task.error_code == null ? null : String(task.error_code),
      findings,
      inline_findings: inlineFindings,
      discussion_findings: discussionFindings,
      human_decisions: humanDecisions,
      resolved_comments: resolvedComments,
      human_updates: humanUpdates,
      human_comments: humanComments,
      human_reviews: humanReviews,
      latest_human_update_at: latestHumanUpdateAt,
      head_moves_after_review: headMoves,
      subject_closed: closed?.closed_at != null,
      subject_merged: Number(botPr?.merged ?? 0) === 1,
      subject_merge_known: botPr != null,
    },
    reviewHistoryId,
    latestUpdateId,
  };
}

function developmentSignals(store: Store, task: Row): EvalExperienceSignals {
  const taskId = String(task.id);
  const repositoryId = String(task.repository_id);
  let prNumber: number | null = null;
  let prState: string | null = null;
  let merged = false;
  let mergedKnown = false;
  // A revision task points at an existing PR instead of owning it through source_task_id. Resolve the
  // subject first so "no pull request" only fires when the task really has no PR.
  const subject = resolveSubject(task);
  if (subject.kind === 'pull_request' && subject.number != null) prNumber = subject.number;
  if (prNumber == null && store.hasTable('bot_pull_requests')) {
    const owned = store.get('SELECT number FROM bot_pull_requests WHERE repository_id=? AND source_task_id=? ORDER BY number DESC LIMIT 1', repositoryId, taskId);
    if (owned?.number != null) prNumber = Number(owned.number);
  }
  const input = jsonObject(task.input);
  if (prNumber == null) {
    // A revision round never owns the bot PR row (it keeps the original development task), but it names
    // its PR in `input.bot_pr`; without this fallback the round records a PR number with no state.
    const revisionPr = input.bot_pr && typeof input.bot_pr === 'object' ? input.bot_pr : null;
    if (revisionPr?.number != null) prNumber = Number(revisionPr.number);
  }
  if (prNumber != null && store.hasTable('bot_pr_states')) {
    const state = store.get('SELECT state,merged FROM bot_pr_states WHERE repository_id=? AND number=?', repositoryId, prNumber);
    prState = state?.state == null ? null : String(state.state);
    merged = Number(state?.merged ?? 0) === 1;
    mergedKnown = state != null;
  }
  if (prNumber != null && store.hasTable('task_merge_requests')) {
    const request = store.get("SELECT state FROM task_merge_requests WHERE task_id=? AND state='merged'", taskId);
    if (request) {
      merged = true;
      mergedKnown = true;
    }
  }
  const revisionRequests = Array.isArray(input.revision?.requests) ? input.revision.requests.length : 0;
  return {
    attempts: Number(task.attempt ?? 0),
    phase: task.phase == null ? null : String(task.phase),
    error_code: task.error_code == null ? null : String(task.error_code),
    pr_number: prNumber,
    pr_state: prState,
    merged,
    merged_known: mergedKnown,
    revision_requests: revisionRequests,
  };
}

function requestSignals(task: Row): EvalExperienceSignals {
  const input = jsonObject(task.input);
  const revisionRequests = Array.isArray(input.revision?.requests) ? input.revision.requests.length : 0;
  return {
    attempts: Number(task.attempt ?? 0),
    phase: task.phase == null ? null : String(task.phase),
    error_code: task.error_code == null ? null : String(task.error_code),
    revision_requests: revisionRequests,
  };
}

export function experienceSignals(store: Store, task: Row, work: EvalExperienceWork, options: { botLogin?: string | null } = {}): EvalExperienceSignals {
  if (work === 'review') return reviewEvidence(store, task, options).signals;
  if (work === 'development') return developmentSignals(store, task);
  return requestSignals(task);
}

function resolveSubject(task: Row): { kind: string | null; number: number | null } {
  const kind = String(task.kind);
  const input = jsonObject(task.input);
  const target = input.target && typeof input.target === 'object' ? input.target : null;
  const targetType = target?.type === 'pr' ? 'pull_request' : target?.type === 'issue' ? 'issue' : null;
  // A generic request can carry its only subject in `input.target`, so a target number must win over the
  // (absent) `object_number`; `bot_pr` stays the last fallback for development revision rounds.
  const targetNumber = target?.number == null ? null : Number(target.number);
  const botPr = input.bot_pr && typeof input.bot_pr === 'object' ? input.bot_pr : null;
  const number = targetNumber ?? (task.object_number == null ? null : Number(task.object_number))
    ?? (botPr?.number == null ? null : Number(botPr.number));
  if (kind.endsWith('.pr')) return { kind: 'pull_request', number };
  if (kind.endsWith('.issue')) return { kind: 'issue', number };
  return { kind: targetType, number };
}

export function evalContractEndpoint(store: Store, taskId: string): string | null {
  const record = store.get('SELECT contract FROM task_records WHERE task_id=?', taskId);
  const contract = jsonObject(record?.contract);
  return typeof contract.endpoint === 'string' ? contract.endpoint : null;
}

/** The delivery kind of an existing task, as the ledger and the cohort router both classify it. */
export function evalWorkOfTask(store: Store, task: Row): EvalExperienceWork {
  return evalExperienceWork(String(task.kind), evalContractEndpoint(store, String(task.id)));
}

/**
 * Materialises one task into the ledger. The task is the episode: production rollouts are tasks, and a
 * task already carries its repository, subject, status and contract. The run names the artifacts.
 *
 * Upsert by `task_id` keeps the sweeper idempotent: a later status update rewrites the same row instead
 * of appending a second, contradictory experience.
 */
export function recordEvalExperience(
  store: Store,
  taskId: string,
  options: { actor?: string; audit?: boolean } = {},
): EvalExperienceView {
  if (typeof taskId !== 'string' || !taskId) fail(400, 'eval_invalid_task_id', 'task_id');
  const task = store.get('SELECT * FROM tasks WHERE id=?', taskId);
  if (!task) fail(404, 'task_not_found', 'task_id');
  const row = task!;
  const repositoryId = String(row.repository_id);
  const work = evalWorkOfTask(store, row);
  const runs = store.all('SELECT * FROM task_runs WHERE task_id=? ORDER BY rowid', taskId);
  const primary = pickEvalExperienceRun(runs);
  const artifacts = buildEvalExperienceArtifacts(runs);
  const review = work === 'review' ? reviewEvidence(store, row) : null;
  const signals = review
    ? review.signals
    : work === 'development' ? developmentSignals(store, row) : requestSignals(row);
  const subject = resolveSubject(row);
  const outcome = evalExperienceOutcome(String(row.status));
  const evidence = ['task:' + taskId];
  if (primary) evidence.push('task_runs:' + String(primary.id));
  if (review?.reviewHistoryId != null) evidence.push('task_history:' + review.reviewHistoryId);
  if (review?.latestUpdateId != null) evidence.push('review_updates:' + review.latestUpdateId);
  const startedAt = primary?.started_at == null ? (row.created_at ? String(row.created_at) : null) : String(primary.started_at);
  const endedAt = primary?.ended_at == null
    ? (isEvalExperienceTerminal(String(row.status)) && row.updated_at ? String(row.updated_at) : null)
    : String(primary.ended_at);

  const existing = store.get('SELECT id FROM eval_experiences WHERE task_id=?', taskId);
  const id = existing?.id == null ? randomId() : String(existing.id);
  store.transaction(() => {
    store.run(
      `INSERT INTO eval_experiences(id,task_id,run_id,repository_id,work,role,model,harness,subject_kind,subject_number,head_sha,
         outcome,status,error_code,artifacts,signals,evidence,started_at,ended_at,recorded_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(task_id) DO UPDATE SET
         run_id=excluded.run_id, repository_id=excluded.repository_id, work=excluded.work, role=excluded.role,
         model=excluded.model, harness=excluded.harness, subject_kind=excluded.subject_kind,
         subject_number=excluded.subject_number, head_sha=excluded.head_sha, outcome=excluded.outcome,
         status=excluded.status, error_code=excluded.error_code, artifacts=excluded.artifacts,
         signals=excluded.signals, evidence=excluded.evidence, started_at=excluded.started_at,
         ended_at=excluded.ended_at, recorded_at=excluded.recorded_at`,
      id, taskId, primary?.id == null ? null : String(primary.id), repositoryId, work, artifacts.role,
      artifacts.model, artifacts.harness, subject.kind, subject.number, row.head_sha == null ? null : String(row.head_sha),
      outcome, String(row.status), row.error_code == null ? null : String(row.error_code),
      JSON.stringify(artifacts), JSON.stringify(signals), JSON.stringify(evidence), startedAt, endedAt, nowIso(),
    );
    if (options.audit !== false) store.audit(options.actor ?? 'system', 'eval.experience_recorded', taskId + ':' + outcome, repositoryId);
  });
  return toEvalExperienceView(store.get('SELECT * FROM eval_experiences WHERE task_id=?', taskId)!);
}

export function toEvalExperienceView(row: Row): EvalExperienceView {
  const artifacts = jsonObject(row.artifacts) as unknown as EvalExperienceArtifacts;
  return {
    id: String(row.id),
    task_id: String(row.task_id),
    run_id: row.run_id == null ? null : String(row.run_id),
    repository_id: String(row.repository_id),
    work: String(row.work) as EvalExperienceWork,
    role: row.role == null ? null : String(row.role),
    model: row.model == null ? null : String(row.model),
    harness: row.harness == null ? null : String(row.harness),
    subject_kind: row.subject_kind == null ? null : String(row.subject_kind),
    subject_number: row.subject_number == null ? null : Number(row.subject_number),
    head_sha: row.head_sha == null ? null : String(row.head_sha),
    outcome: String(row.outcome) as EvalExperienceOutcome,
    status: String(row.status),
    error_code: row.error_code == null ? null : String(row.error_code),
    artifacts: {
      role: artifacts.role ?? null,
      role_revision: artifacts.role_revision ?? null,
      skills: Array.isArray(artifacts.skills) ? artifacts.skills : [],
      harness: artifacts.harness ?? null,
      model: artifacts.model ?? null,
      policy_revision: artifacts.policy_revision ?? null,
      runs: Array.isArray(artifacts.runs) ? artifacts.runs : [],
    },
    signals: jsonObject(row.signals) as unknown as EvalExperienceSignals,
    evidence: jsonArray(row.evidence).filter((item): item is string => typeof item === 'string'),
    started_at: row.started_at == null ? null : String(row.started_at),
    ended_at: row.ended_at == null ? null : String(row.ended_at),
    recorded_at: String(row.recorded_at),
  };
}

export function getEvalExperience(store: Store, id: string): EvalExperienceView {
  const row = store.get('SELECT * FROM eval_experiences WHERE id=?', id);
  if (!row) fail(404, 'eval_experience_not_found', 'id');
  return toEvalExperienceView(row!);
}

export function listEvalExperiences(
  store: Store,
  options: {
    repositoryId?: string;
    work?: EvalExperienceWork;
    outcome?: EvalExperienceOutcome;
    role?: string;
    errorCode?: string;
    since?: string;
    until?: string;
    offset?: number;
    limit?: number;
  } = {},
): { experiences: EvalExperienceView[]; total: number; next_offset: number | null } {
  const clauses: string[] = [];
  const args: string[] = [];
  if (options.repositoryId) { clauses.push('repository_id=?'); args.push(options.repositoryId); }
  if (options.work) { clauses.push('work=?'); args.push(options.work); }
  if (options.outcome) { clauses.push('outcome=?'); args.push(options.outcome); }
  if (options.role) { clauses.push('coalesce(role,\'\')=?'); args.push(options.role); }
  if (options.errorCode) { clauses.push('coalesce(error_code,\'\')=?'); args.push(options.errorCode); }
  if (options.since) { clauses.push('coalesce(ended_at, started_at, recorded_at)>=?'); args.push(options.since); }
  if (options.until) { clauses.push('coalesce(ended_at, started_at, recorded_at)<=?'); args.push(options.until); }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const total = Number(store.get(`SELECT count(*) n FROM eval_experiences ${where}`, ...args)?.n ?? 0);
  const experiences = store.all(
    `SELECT * FROM eval_experiences ${where} ORDER BY coalesce(ended_at, started_at, recorded_at) DESC, id DESC LIMIT ? OFFSET ?`,
    ...args, limit, offset,
  ).map(toEvalExperienceView);
  return { experiences, total, next_offset: offset + experiences.length < total ? offset + experiences.length : null };
}

/**
 * Incremental, idempotent sweep. It picks terminal tasks whose ledger row is missing or older than the
 * task's own `updated_at`, so a task that later fails or merges is re-recorded, not duplicated. Each call
 * is bounded; callers repeat it until `has_more` is false.
 */
export function sweepEvalExperiences(
  store: Store,
  options: { repositoryId?: string; limit?: number; actor?: string } = {},
): { processed: number; recorded: number; failed: number; has_more: boolean } {
  const limit = Math.min(1_000, Math.max(1, Number.isSafeInteger(options.limit) ? Number(options.limit) : 200));
  const statuses = EVAL_EXPERIENCE_TERMINAL_STATUSES.map(() => '?').join(',');
  const args: string[] = [...EVAL_EXPERIENCE_TERMINAL_STATUSES];
  const repository = options.repositoryId ? 'AND t.repository_id=?' : '';
  if (options.repositoryId) args.push(options.repositoryId);
  // A merge or review closure is written to its own table and never bumps `tasks.updated_at`, so the
  // freshness test has to include the subject rows or an episode recorded while the PR was open would
  // keep claiming `merged:false` forever.
  const mergedLater = store.hasTable('task_merge_requests')
    ? ' OR EXISTS (SELECT 1 FROM task_merge_requests m WHERE m.task_id=t.id AND m.updated_at > e.recorded_at)' : '';
  // `tasks.object_number` is the Issue for a development task, not the bot PR it opened. Follow the
  // owned PR row and the revision round's `input.bot_pr` so a later merge of the actual PR re-records.
  const stateLater = store.hasTable('bot_pr_states')
    ? ` OR EXISTS (
        SELECT 1 FROM bot_pr_states s
        WHERE s.repository_id=t.repository_id AND s.updated_at > e.recorded_at
          AND (
            (t.kind LIKE '%.pr' AND s.number=t.object_number)
            OR s.number=(CASE WHEN json_valid(t.input) THEN json_extract(t.input,'$.bot_pr.number') END)
            OR EXISTS (SELECT 1 FROM bot_pull_requests b
                       WHERE b.repository_id=t.repository_id AND b.source_task_id=t.id AND b.number=s.number)
          )
      )` : '';
  // A reviewed Issue/PR closes in `review_objects.closed_at`, which also does not bump `tasks.updated_at`.
  // Resolve the same subject number/kind the evidence reader uses, including a target-only request.
  const reviewLater = store.hasTable('review_objects')
    ? ` OR EXISTS (
        SELECT 1 FROM review_objects o
        WHERE o.repository_id=t.repository_id
          AND o.closed_at IS NOT NULL
          AND (
            (typeof(o.closed_at)='integer'
              AND o.closed_at > (julianday(e.recorded_at) - 2440587.5) * 86400000)
            OR (typeof(o.closed_at)='text' AND julianday(o.closed_at) > julianday(e.recorded_at))
          )
          AND o.object_number = COALESCE(
            CASE WHEN json_valid(t.input) THEN json_extract(t.input,'$.target.number') END,
            t.object_number,
            CASE WHEN json_valid(t.input) THEN json_extract(t.input,'$.bot_pr.number') END
          )
          AND o.kind = CASE
            WHEN t.kind LIKE '%.issue' THEN 'review.issue'
            WHEN t.kind LIKE '%.pr' THEN 'review.pr'
            WHEN json_valid(t.input) AND json_extract(t.input,'$.target.type')='issue' THEN 'review.issue'
            ELSE 'review.pr'
          END
      )` : '';
  const rows = store.all(
    `SELECT t.id FROM tasks t LEFT JOIN eval_experiences e ON e.task_id=t.id
     WHERE t.status IN (${statuses})
       AND (e.task_id IS NULL OR e.recorded_at < t.updated_at${mergedLater}${stateLater}${reviewLater}) ${repository}
     ORDER BY t.updated_at, t.id LIMIT ?`,
    ...args, limit + 1,
  );
  const hasMore = rows.length > limit;
  const selected = rows.slice(0, limit);
  let recorded = 0;
  let failed = 0;
  for (const row of selected) {
    try {
      recordEvalExperience(store, String(row.id), { actor: options.actor ?? 'system', audit: false });
      recorded += 1;
    } catch {
      // One malformed episode must not stop the sweep; its task stays eligible and is retried next time.
      failed += 1;
    }
  }
  return { processed: selected.length, recorded, failed, has_more: hasMore };
}

/**
 * Runs the sweep on a timer. It processes a bounded number of pages per tick so a large historical
 * backfill never blocks the event loop; the next tick continues where this one stopped.
 */
export class EvalExperienceSweep {
  private timer: ReturnType<typeof setInterval> | null = null;
  private deferred: ReturnType<typeof setTimeout> | null = null;
  constructor(private readonly store: Store) {}

  start(intervalMs = 10 * 60_000, pages = 5): this {
    if (this.timer) return this;
    const tick = () => {
      try {
        for (let page = 0; page < pages; page += 1) {
          const result = sweepEvalExperiences(this.store, { limit: 200 });
          if (!result.has_more) break;
        }
      } catch (error) {
        // A busy or closing database must not take the process down from a timer callback; the next
        // interval retries the same rows, but the failure stays visible in the log.
        console.error('[eval] experience sweep failed:', error);
      }
    };
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref();
    // Defer the backfill so boot is not blocked by a multi-second first sweep.
    this.deferred = setTimeout(tick, 0);
    this.deferred.unref();
    return this;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.deferred) clearTimeout(this.deferred);
    this.timer = null;
    this.deferred = null;
  }
}

export function evalExperienceSummary(
  store: Store,
  options: { repositoryId?: string; since?: string; until?: string } = {},
): EvalExperienceSummary {
  const clauses: string[] = [];
  const args: string[] = [];
  if (options.repositoryId) { clauses.push('repository_id=?'); args.push(options.repositoryId); }
  if (options.since) { clauses.push('coalesce(ended_at, started_at, recorded_at)>=?'); args.push(options.since); }
  if (options.until) { clauses.push('coalesce(ended_at, started_at, recorded_at)<=?'); args.push(options.until); }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const byOutcome: Record<string, number> = {};
  for (const row of store.all(`SELECT outcome,count(*) n FROM eval_experiences ${where} GROUP BY outcome`, ...args)) {
    byOutcome[String(row.outcome)] = Number(row.n);
  }
  const byWork: Record<string, number> = {};
  for (const row of store.all(`SELECT work,count(*) n FROM eval_experiences ${where} GROUP BY work`, ...args)) {
    byWork[String(row.work)] = Number(row.n);
  }
  const byRole = store.all(
    `SELECT role,
       count(*) total,
       sum(CASE WHEN outcome IN ('delivered','pr_opened') THEN 1 ELSE 0 END) delivered,
       sum(CASE WHEN outcome='failed' THEN 1 ELSE 0 END) failed
     FROM eval_experiences ${where} GROUP BY role ORDER BY total DESC, role`,
    ...args,
  ).map(row => ({ role: row.role == null ? null : String(row.role), total: Number(row.total), delivered: Number(row.delivered), failed: Number(row.failed) }));
  const errorWhere = where ? `${where} AND error_code IS NOT NULL` : 'WHERE error_code IS NOT NULL';
  const byError = store.all(
    `SELECT error_code,count(*) n FROM eval_experiences ${errorWhere} GROUP BY error_code ORDER BY n DESC, error_code LIMIT 20`,
    ...args,
  ).map(row => ({ error_code: String(row.error_code), total: Number(row.n) }));
  const byModel = store.all(
    `SELECT model,
       count(*) total,
       sum(CASE WHEN outcome IN ('delivered','pr_opened') THEN 1 ELSE 0 END) delivered,
       sum(CASE WHEN outcome='failed' THEN 1 ELSE 0 END) failed
     FROM eval_experiences ${where} GROUP BY model ORDER BY total DESC, model`,
    ...args,
  ).map(row => ({ model: row.model == null ? null : String(row.model), total: Number(row.total), delivered: Number(row.delivered), failed: Number(row.failed) }));
  const bounds = store.get(
    `SELECT count(*) total, min(coalesce(ended_at, started_at, recorded_at)) "from", max(coalesce(ended_at, started_at, recorded_at)) "to" FROM eval_experiences ${where}`,
    ...args,
  );
  return {
    total: Number(bounds?.total ?? 0),
    from: bounds?.from == null ? null : String(bounds.from),
    to: bounds?.to == null ? null : String(bounds.to),
    by_outcome: byOutcome,
    by_work: byWork,
    by_role: byRole,
    by_error: byError,
    by_model: byModel,
  };
}

export function isEvalExperienceWork(value: unknown): value is EvalExperienceWork {
  return typeof value === 'string' && (EVAL_EXPERIENCE_WORK as readonly string[]).includes(value);
}

export function isEvalExperienceOutcome(value: unknown): value is EvalExperienceOutcome {
  return typeof value === 'string' && (EVAL_EXPERIENCE_OUTCOMES as readonly string[]).includes(value);
}

import type { Store } from '../storage/database.js';
import { fail } from '../core/security.js';
import {
  toEvalExperienceView,
  type EvalExperienceSignals,
  type EvalExperienceSkillRef,
  type EvalExperienceView,
} from './experience.js';
import type { EvalCohortArm, EvalExperienceOutcome, EvalExperienceWork } from './storage.js';

/**
 * Failure diagnosis over the experience ledger.
 *
 * A signature is a hypothesis, not a verdict: it names an observable pattern worth a closer look. It never
 * claims a root cause, never edits an artifact and never calls a model.
 */
export interface EvalDiagnosisInput {
  work: EvalExperienceWork;
  outcome: EvalExperienceOutcome;
  error_code: string | null;
  signals: EvalExperienceSignals;
}

export interface EvalDiagnosisExample {
  experience_id: string;
  task_id: string;
  subject_kind: string | null;
  subject_number: number | null;
  head_sha: string | null;
  outcome: EvalExperienceOutcome;
  recorded_at: string;
}

export type EvalDiagnosisArm = EvalCohortArm | 'none';

export interface EvalDiagnosisCluster {
  key: string;
  work: EvalExperienceWork;
  role: string | null;
  signature: string;
  episodes: number;
  repositories: number;
  first_seen: string | null;
  last_seen: string | null;
  errors: Record<string, number>;
  arms: Record<EvalDiagnosisArm, number>;
  skills: { id: string; revision: number | null; episodes: number }[];
  models: { model: string | null; episodes: number }[];
  examples: EvalDiagnosisExample[];
}

export interface EvalDiagnosisReport {
  scanned: number;
  failures: number;
  truncated: boolean;
  clusters: EvalDiagnosisCluster[];
}

const delivered = new Set<EvalExperienceOutcome>(['delivered', 'pr_opened']);

/**
 * Classifies one episode into zero or more observable patterns.
 *
 * - `task_failed[:code]`: the task itself ended as failed.
 * - `review_missed_human_activity`: people commented or reviewed, the reviewer produced no finding.
 * - `review_findings_without_followup`: findings exist, but no human response and no new head was recorded.
 * - `review_subject_closed_unmerged`: a bot PR closed without merging after review.
 * - `development_no_pull_request`: a development task delivered without opening a pull request.
 * - `development_pr_closed_unmerged`: the bot PR closed without merging.
 *
 * Merge/close rules fire only when the state is actually observed (`*_known`). An unknown state is never
 * read as "not merged".
 */
export function classifyEvalExperienceFailure(input: EvalDiagnosisInput): string[] {
  const signals = input.signals ?? {};
  const found: string[] = [];
  const add = (signature: string) => { if (!found.includes(signature)) found.push(signature); };

  if (input.outcome === 'failed') {
    const code = typeof input.error_code === 'string' && input.error_code ? input.error_code : null;
    add(code ? 'task_failed:' + code : 'task_failed');
  }

  if (input.work === 'review') {
    const humanActivity = Number(signals.human_comments ?? 0) + Number(signals.human_reviews ?? 0);
    const findings = Number(signals.findings ?? 0);
    if (humanActivity > 0 && findings === 0) add('review_missed_human_activity');
    if (findings > 0 && Number(signals.human_updates ?? 0) === 0 && Number(signals.head_moves_after_review ?? 0) === 0) {
      add('review_findings_without_followup');
    }
    if (signals.subject_merge_known === true && signals.subject_closed === true && signals.subject_merged !== true) {
      add('review_subject_closed_unmerged');
    }
  }

  if (input.work === 'development') {
    if (signals.pr_number == null && delivered.has(input.outcome)) add('development_no_pull_request');
    if (signals.merged_known === true && signals.pr_state === 'closed' && signals.merged !== true) {
      add('development_pr_closed_unmerged');
    }
  }

  return found;
}

function primarySkills(view: EvalExperienceView): EvalExperienceSkillRef[] {
  return Array.isArray(view.artifacts.skills) ? view.artifacts.skills : [];
}

interface MutableCluster {
  key: string;
  work: EvalExperienceWork;
  role: string | null;
  signature: string;
  episodes: number;
  repositories: Set<string>;
  first_seen: string | null;
  last_seen: string | null;
  errors: Record<string, number>;
  arms: Record<EvalDiagnosisArm, number>;
  skills: Map<string, { id: string; revision: number | null; episodes: number }>;
  models: Map<string, { model: string | null; episodes: number }>;
  examples: EvalDiagnosisExample[];
}

export function diagnoseEvalExperiences(
  store: Store,
  options: {
    repositoryId?: string;
    work?: EvalExperienceWork;
    role?: string;
    since?: string;
    until?: string;
    minCount?: number;
    limit?: number;
    scanLimit?: number;
  } = {},
): EvalDiagnosisReport {
  const clauses: string[] = [];
  const args: string[] = [];
  if (options.repositoryId) { clauses.push('e.repository_id=?'); args.push(options.repositoryId); }
  if (options.work) { clauses.push('e.work=?'); args.push(options.work); }
  if (options.role !== undefined) {
    const role = options.role.trim();
    if (!role) fail(400, 'eval_invalid_role', 'role');
    // `unknown` is the sentinel used in cluster keys for episodes with no role; a real role named
    // `unknown` is not addressable, which keeps the filter and the displayed key identical.
    if (role === 'unknown') clauses.push('e.role IS NULL');
    else { clauses.push('e.role=?'); args.push(role); }
  }
  // `recorded_at` is the ledger write time and moves on re-record. Episode time is when the task actually
  // ended, falling back to when it started and only then to ingestion.
  const episodeTime = 'coalesce(e.ended_at,e.started_at,e.recorded_at)';
  if (options.since) { clauses.push(`${episodeTime}>=?`); args.push(options.since); }
  if (options.until) { clauses.push(`${episodeTime}<=?`); args.push(options.until); }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const scanLimit = Math.min(20_000, Math.max(1, Number.isSafeInteger(options.scanLimit) ? Number(options.scanLimit) : 5_000));
  const rows = store.all(
    `SELECT e.*, a.arm cohort_arm FROM eval_experiences e
     LEFT JOIN eval_cohort_assignments a ON a.task_id=e.task_id
     ${where} ORDER BY ${episodeTime} DESC, e.id DESC LIMIT ?`,
    ...args, scanLimit + 1,
  );
  const truncated = rows.length > scanLimit;
  const selected = rows.slice(0, scanLimit);
  const clusters = new Map<string, MutableCluster>();
  let failures = 0;

  for (const row of selected) {
    const view = toEvalExperienceView(row);
    const signatures = classifyEvalExperienceFailure({
      work: view.work,
      outcome: view.outcome,
      error_code: view.error_code,
      signals: view.signals,
    });
    if (!signatures.length) continue;
    failures += 1;
    const arm: EvalDiagnosisArm = row.cohort_arm === 'candidate' || row.cohort_arm === 'control' ? row.cohort_arm : 'none';
    for (const signature of signatures) {
      const key = `${view.work}:${view.role ?? 'unknown'}:${signature}`;
      let cluster = clusters.get(key);
      if (!cluster) {
        cluster = {
          key, work: view.work, role: view.role, signature, episodes: 0, repositories: new Set(),
          first_seen: null, last_seen: null, errors: {}, arms: { control: 0, candidate: 0, none: 0 },
          skills: new Map(), models: new Map(), examples: [],
        };
        clusters.set(key, cluster);
      }
      cluster.episodes += 1;
      cluster.arms[arm] += 1;
      cluster.repositories.add(view.repository_id);
      const episodeAt = view.ended_at ?? view.started_at ?? view.recorded_at;
      if (cluster.first_seen === null || episodeAt < cluster.first_seen) cluster.first_seen = episodeAt;
      if (cluster.last_seen === null || episodeAt > cluster.last_seen) cluster.last_seen = episodeAt;
      if (view.error_code) cluster.errors[view.error_code] = (cluster.errors[view.error_code] ?? 0) + 1;
      for (const skill of primarySkills(view)) {
        const skillKey = `${skill.id}@${skill.revision ?? '?'}`;
        const entry = cluster.skills.get(skillKey) ?? { id: skill.id, revision: skill.revision, episodes: 0 };
        entry.episodes += 1;
        cluster.skills.set(skillKey, entry);
      }
      const model = view.artifacts.model ?? view.model ?? null;
      const modelKey = model ?? 'unknown';
      const modelEntry = cluster.models.get(modelKey) ?? { model, episodes: 0 };
      modelEntry.episodes += 1;
      cluster.models.set(modelKey, modelEntry);
      if (cluster.examples.length < 5) {
        cluster.examples.push({
          experience_id: view.id,
          task_id: view.task_id,
          subject_kind: view.subject_kind,
          subject_number: view.subject_number,
          head_sha: view.head_sha,
          outcome: view.outcome,
          recorded_at: view.recorded_at,
        });
      }
    }
  }

  const minCount = Math.max(1, Number.isSafeInteger(options.minCount) ? Number(options.minCount) : 1);
  const limit = Math.min(200, Math.max(1, Number.isSafeInteger(options.limit) ? Number(options.limit) : 50));
  const result = [...clusters.values()]
    .filter(cluster => cluster.episodes >= minCount)
    .sort((a, b) => b.episodes - a.episodes || a.key.localeCompare(b.key))
    .slice(0, limit)
    .map(cluster => ({
      key: cluster.key,
      work: cluster.work,
      role: cluster.role,
      signature: cluster.signature,
      episodes: cluster.episodes,
      repositories: cluster.repositories.size,
      first_seen: cluster.first_seen,
      last_seen: cluster.last_seen,
      errors: cluster.errors,
      arms: cluster.arms,
      skills: [...cluster.skills.values()].sort((a, b) => b.episodes - a.episodes),
      models: [...cluster.models.values()].sort((a, b) => b.episodes - a.episodes),
      examples: cluster.examples,
    }));
  return { scanned: selected.length, failures, truncated, clusters: result };
}

import type { Store } from '../storage/database.js';
import { fail } from '../core/security.js';
import { roleConfiguration } from '../roles/definition.js';
import { authorEvalCandidate, evalAuthorErrorCode, type EvalAuthorDeps, type EvalAuthoringRunView } from './author.js';
import { evalRoleBoundLibraryVersions } from './canary.js';
import type { EvalCohortView } from './cohort.js';
import { diagnoseEvalExperiences } from './diagnose.js';
import type { EvalExperienceWork } from './storage.js';

const nowIso = (value: number) => new Date(value).toISOString();
const READ_ONLY_KINDS = new Set(['observer', 'evaluator']);

export interface EvalLoopOptions {
  repositoryId?: string;
  /** Candidates authored in one cycle. */
  max?: number;
  minEpisodes?: number;
  cooldownMs?: number;
  maxPerDay?: number;
  trafficBps?: number;
  maxRepositories?: number;
  actor?: string;
  now?: number;
  deps?: EvalAuthorDeps;
}

export interface EvalLoopSkip {
  repository_id: string;
  cluster_key: string;
  signature: string;
  reason: string;
}

export interface EvalLoopAuthored {
  repository_id: string;
  cluster_key: string;
  run: EvalAuthoringRunView;
  cohort: EvalCohortView | null;
}

export interface EvalLoopResult {
  considered: number;
  authored: EvalLoopAuthored[];
  skipped: EvalLoopSkip[];
}

interface CandidateCluster {
  repositoryId: string;
  work: EvalExperienceWork;
  role: string;
  skillId: string;
  clusterKey: string;
  signature: string;
  episodes: number;
}

/**
 * One bounded self-improvement cycle. It only proposes: authoring creates an immutable version and, when it
 * succeeds, a cohort that measures it on production traffic. Promotion is still the canary layer's explicit
 * action, so an unattended loop can never widen a live role by itself.
 */
export async function runEvalLoopCycle(store: Store, options: EvalLoopOptions = {}): Promise<EvalLoopResult> {
  // The background runner and a manual POST share this guard, so two cycles can never read the same daily
  // usage and then both write past the cap.
  if (activeLoops.has(store)) fail(409, 'eval_loop_running');
  activeLoops.add(store);
  try {
    return await runEvalLoopCycleInner(store, options);
  } finally {
    activeLoops.delete(store);
  }
}

const activeLoops = new WeakSet<Store>();

async function runEvalLoopCycleInner(store: Store, options: EvalLoopOptions): Promise<EvalLoopResult> {
  const nowMs = options.now ?? Date.now();
  const max = bounded(options.max, 1, 1, 10);
  const minEpisodes = bounded(options.minEpisodes, 5, 1, 100_000);
  const cooldownMs = bounded(options.cooldownMs, 24 * 60 * 60_000, 0, 365 * 24 * 60 * 60_000);
  const maxPerDay = bounded(options.maxPerDay, 3, 1, 100);
  const trafficBps = bounded(options.trafficBps, 500, 1, 5_000);
  const maxRepositories = bounded(options.maxRepositories, 20, 1, 200);
  const actor = options.actor ?? 'system';
  const since = nowIso(nowMs - 30 * 24 * 60 * 60_000);
  const cooldownCutoff = nowIso(nowMs - cooldownMs);
  const dayCutoff = nowIso(nowMs - 24 * 60 * 60_000);

  const repositories = options.repositoryId
    ? store.get('SELECT id FROM repositories WHERE id=?', options.repositoryId) ? [String(options.repositoryId)] : fail(404, 'repository_not_found', 'repository_id')
    : store.all(
      'SELECT repository_id, count(*) n FROM eval_experiences WHERE recorded_at>=? GROUP BY repository_id ORDER BY n DESC, repository_id LIMIT ?',
      since, maxRepositories,
    ).map(row => String(row.repository_id));

  const result: EvalLoopResult = { considered: 0, authored: [], skipped: [] };
  const authoredSkills = new Set<string>();
  const authoredByRepository = new Map<string, number>();

  for (const repositoryId of repositories) {
    if (result.authored.length >= max) break;
    const report = diagnoseEvalExperiences(store, {
      repositoryId, minCount: minEpisodes, limit: 200, scanLimit: 5_000,
    });
    const candidates = report.clusters.map(cluster => ({ cluster, evaluation: evaluateCluster(store, repositoryId, cluster) }));
    if (!candidates.length) continue;

    const daily = Number(store.get(
      'SELECT count(*) n FROM eval_authoring_runs WHERE repository_id=? AND created_at>=?',
      repositoryId, dayCutoff,
    )?.n ?? 0);
    if (daily >= maxPerDay) {
      for (const { cluster } of candidates) {
        result.considered += 1;
        result.skipped.push(skipCluster(repositoryId, cluster, 'daily_cap'));
      }
      continue;
    }

    for (const { cluster, evaluation } of candidates) {
      if (result.authored.length >= max) break;
      result.considered += 1;
      if (!evaluation.candidate) {
        result.skipped.push(skipCluster(repositoryId, cluster, evaluation.reason));
        continue;
      }
      const candidate = evaluation.candidate;
      // The day cap is per repository: work already authored for another project in this cycle must not
      // consume this project's remaining budget.
      if (daily + (authoredByRepository.get(repositoryId) ?? 0) >= maxPerDay) {
        result.skipped.push(skipCluster(repositoryId, cluster, 'daily_cap'));
        continue;
      }
      if (authoredSkills.has(candidate.skillId)) {
        result.skipped.push(skipCluster(repositoryId, cluster, 'skill_already_authored'));
        continue;
      }
      const reason = skipReason(store, repositoryId, candidate, cooldownCutoff);
      if (reason) {
        result.skipped.push(skipCluster(repositoryId, cluster, reason));
        continue;
      }
      try {
        const authored = await authorEvalCandidate(store, {
          repository_id: repositoryId,
          skill_id: candidate.skillId,
          work: candidate.work,
          role: candidate.role,
          cluster_key: candidate.clusterKey,
          start_cohort: true,
          traffic_bps: trafficBps,
          cohort_name: `loop:${candidate.signature}`.slice(0, 120),
        }, actor, options.deps);
        // A no-op rewrite produced neither a version nor a cohort; it must not consume the cycle or block
        // another cluster of the same skill.
        if (authored.run.status === 'no_change') {
          result.skipped.push(skipCluster(repositoryId, cluster, 'no_change'));
          continue;
        }
        authoredSkills.add(candidate.skillId);
        result.authored.push({
          repository_id: repositoryId,
          cluster_key: candidate.clusterKey,
          run: authored.run,
          cohort: authored.cohort,
        });
      } catch (error) {
        result.skipped.push(skipCluster(repositoryId, cluster, 'authoring_failed:' + evalAuthorErrorCode(error)));
      } finally {
        // Count the attempt, not the success: a provider or parse failure already wrote a run row and called
        // the model, so it must consume the same per-repository daily budget.
        authoredByRepository.set(repositoryId, (authoredByRepository.get(repositoryId) ?? 0) + 1);
      }
    }
  }
  return result;
}

function bounded(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) fail(400, 'eval_invalid_loop_option');
  return Number(value);
}

function skipCluster(
  repositoryId: string,
  cluster: { key: string; signature: string },
  reason: string,
): EvalLoopSkip {
  return {
    repository_id: repositoryId,
    cluster_key: cluster.key,
    signature: cluster.signature,
    reason,
  };
}

interface ClusterLike {
  key: string;
  work: EvalExperienceWork;
  role: string | null;
  signature: string;
  episodes: number;
  skills: { id: string; episodes: number }[];
}

/**
 * A cluster is actionable only when its role is read-only, the skill is a console skill in the same project,
 * the skill is the one the role is actually bound to, and the candidate version would extend the live
 * version rather than an older one. Every rejection carries a reason the loop result can show.
 */
function evaluateCluster(
  store: Store,
  repositoryId: string,
  cluster: ClusterLike,
): { candidate: CandidateCluster; reason?: undefined } | { candidate?: undefined; reason: string } {
  if (!cluster.role) return { reason: 'role_missing' };
  const config = roleConfiguration(store, repositoryId);
  const role = config.roles.find(item => item.role_id === cluster.role);
  if (!role) return { reason: 'role_missing' };
  if (!READ_ONLY_KINDS.has(role.kind)) return { reason: 'role_not_read_only' };
  if (!cluster.skills.length) return { reason: 'no_console_skill' };
  let sawConsole = false;
  let sawBound = false;
  for (const entry of cluster.skills) {
    const skill = store.get('SELECT id,origin,latest_version FROM skills WHERE id=? AND repository_id=?', entry.id, repositoryId);
    if (!skill || String(skill.origin) !== 'console') continue;
    sawConsole = true;
    const bound = evalRoleBoundLibraryVersions(store, repositoryId, cluster.role, String(skill.id));
    if (!bound.length) continue;
    sawBound = true;
    if (bound.some(version => version !== Number(skill.latest_version))) continue;
    return {
      candidate: {
        repositoryId,
        work: cluster.work,
        role: cluster.role,
        skillId: String(skill.id),
        clusterKey: cluster.key,
        signature: cluster.signature,
        episodes: cluster.episodes,
      },
    };
  }
  return { reason: !sawConsole ? 'no_console_skill' : !sawBound ? 'skill_not_bound' : 'skill_version_mismatch' };
}

function skipReason(store: Store, repositoryId: string, candidate: CandidateCluster, cooldownCutoff: string): string | null {
  // The uniqueness rule (and `createEvalCohort`) is one active cohort per (repository, work, role); asking
  // with `skill_id` here would miss an active cohort on another skill of the same role and then fail after
  // paying for a model call.
  const active = store.get(
    "SELECT 1 FROM eval_cohorts WHERE repository_id=? AND work=? AND role=? AND status='active'",
    repositoryId, candidate.work, candidate.role,
  );
  if (active) return 'active_cohort';
  const recent = store.get(
    'SELECT 1 FROM eval_authoring_runs WHERE repository_id=? AND cluster_key=? AND created_at>=? LIMIT 1',
    repositoryId, candidate.clusterKey, cooldownCutoff,
  );
  if (recent) return 'cooldown';
  return null;
}

/**
 * Periodic runner. It is disabled by default; `BOT_EVAL_LOOP_MS` must be set explicitly, and every cycle is
 * still bounded by the same per-cycle and per-day caps.
 */
export class EvalLoopSweep {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  constructor(
    private readonly store: Store,
    private readonly options: EvalLoopOptions = {},
    private readonly cycle: (store: Store, options: EvalLoopOptions) => Promise<EvalLoopResult> = runEvalLoopCycle,
  ) {}

  start(intervalMs: number): this {
    if (this.timer) return this;
    const tick = () => {
      if (this.running) return;
      this.running = true;
      void this.cycle(this.store, this.options)
        .then(result => this.record(result))
        .catch(error => console.error('[eval] loop cycle failed:', error instanceof Error ? error.message : String(error)))
        .finally(() => { this.running = false; });
    };
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref();
    tick();
    return this;
  }

  /** An unattended cycle must leave an explanation even when it authors nothing. */
  private record(result: EvalLoopResult): void {
    const reasons: Record<string, number> = {};
    for (const skip of result.skipped) reasons[skip.reason] = (reasons[skip.reason] ?? 0) + 1;
    const summary = {
      considered: result.considered,
      authored: result.authored.length,
      skipped: result.skipped.length,
      reasons,
    };
    console.log('[eval] loop cycle ' + JSON.stringify(summary));
    if (result.considered > 0) {
      this.store.audit(this.options.actor ?? 'system', 'eval.loop_cycle', JSON.stringify(summary));
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

import type { Store } from '../storage/database.js';
import { superAdmin, type Actor } from '../app/auth.js';
import { fail, type Json } from '../core/security.js';
import {
  createEvalSet,
  createEvalTask,
  getEvalSet,
  getEvalTask,
  importEvalTaskFromHistory,
  listEvalSets,
  listEvalTasks,
  retireEvalTask,
  updateEvalTask,
} from './service.js';
import {
  createEvalRun,
  evalBudgetLimits,
  finalizeEvalRun,
  getEvalRun,
  listEvalRuns,
  recordEvalResult,
  recordEvalUsage,
  setEvalBudgetLimits,
} from './runs.js';
import {
  evalRunRoot,
  evalTimeoutMs,
  executeEvalRun,
  sidecarRunner,
  type EvalRunner,
} from './rsi.js';
import { createEvalCandidate, getEvalCandidate, listEvalCandidates } from './candidates.js';
import {
  decideAndRecordEvalGate,
  listEvalGateDecisions,
  measureEvalNoiseBand,
  promoteEvalCandidate,
  rollbackEvalCandidate,
  sidecarGate,
  type EvalGateRunner,
} from './gate.js';
import { type EvalGuardRunner } from './scope.js';
import {
  createEvalCohort,
  evalCohortReport,
  getEvalCohort,
  isEvalCohortArm,
  listEvalCohortAssignments,
  listEvalCohorts,
  setEvalCohortStatus,
} from './cohort.js';
import { diagnoseEvalExperiences } from './diagnose.js';
import {
  applyEvalCanaryDecision,
  decideAndRecordEvalCanary,
  listEvalCanaryDecisions,
  sweepEvalCanaries,
  type EvalCanaryPolicy,
} from './canary.js';
import { authorEvalCandidate, getEvalAuthoringRun, listEvalAuthoringRuns, type EvalAuthorInput } from './author.js';
import { runEvalLoopCycle } from './loop.js';
import {
  evalExperienceSummary,
  getEvalExperience,
  listEvalExperiences,
  recordEvalExperience,
  sweepEvalExperiences,
} from './experience.js';
import {
  EVAL_AUTHORING_STATUSES,
  EVAL_CANDIDATE_STATUSES,
  EVAL_EXPERIENCE_OUTCOMES,
  EVAL_EXPERIENCE_WORK,
  EVAL_SPLITS,
  EVAL_TASK_STATUSES,
  type EvalCandidateStatus,
  type EvalExperienceOutcome,
  type EvalExperienceWork,
  type EvalSplit,
  type EvalTaskStatus,
} from './storage.js';

const setRoute = /^\/api\/eval\/sets\/([A-Za-z0-9_-]{1,120})$/;
const setTasksRoute = /^\/api\/eval\/sets\/([A-Za-z0-9_-]{1,120})\/tasks$/;
const setRunsRoute = /^\/api\/eval\/sets\/([A-Za-z0-9_-]{1,120})\/runs$/;
const setCandidatesRoute = /^\/api\/eval\/sets\/([A-Za-z0-9_-]{1,120})\/candidates$/;
const candidateRoute = /^\/api\/eval\/candidates\/([A-Za-z0-9_-]{1,120})$/;
const candidateGateRoute = /^\/api\/eval\/candidates\/([A-Za-z0-9_-]{1,120})\/gate$/;
const candidateRollbackRoute = /^\/api\/eval\/candidates\/([A-Za-z0-9_-]{1,120})\/rollback$/;
const gatePromoteRoute = /^\/api\/eval\/gates\/([A-Za-z0-9_-]{1,120})\/promote$/;
const taskRoute = /^\/api\/eval\/tasks\/([A-Za-z0-9_-]{1,120})$/;
const taskRetireRoute = /^\/api\/eval\/tasks\/([A-Za-z0-9_-]{1,120})\/retire$/;
const runRoute = /^\/api\/eval\/runs\/([A-Za-z0-9_-]{1,120})$/;
const runResultsRoute = /^\/api\/eval\/runs\/([A-Za-z0-9_-]{1,120})\/results$/;
const runFinalizeRoute = /^\/api\/eval\/runs\/([A-Za-z0-9_-]{1,120})\/finalize$/;
const runExecuteRoute = /^\/api\/eval\/runs\/([A-Za-z0-9_-]{1,120})\/execute$/;
const runUsageRoute = /^\/api\/eval\/runs\/([A-Za-z0-9_-]{1,120})\/usage$/;
const budgetRoute = /^\/api\/eval\/budgets\/([A-Za-z0-9_-]{1,120})$/;
const experienceRoute = /^\/api\/eval\/experiences\/([A-Za-z0-9_-]{1,120})$/;
const cohortRoute = /^\/api\/eval\/cohorts\/([A-Za-z0-9_-]{1,120})$/;
const cohortActionRoute = /^\/api\/eval\/cohorts\/([A-Za-z0-9_-]{1,120})\/(report|assignments|pause|stop|canary|canaries)$/;
const canaryApplyRoute = /^\/api\/eval\/canaries\/([A-Za-z0-9_-]{1,120})\/apply$/;
const authorRoute = /^\/api\/eval\/authors\/([A-Za-z0-9_-]{1,120})$/;

/** Injected in tests; production uses the pinned CO-RSI sidecar on the control plane's PATH. */
export interface EvalApiOptions {
  runner?: EvalRunner;
  guard?: EvalGuardRunner;
  gate?: EvalGateRunner;
  root?: string;
  timeoutMs?: number;
}

/**
 * Runs currently handed to the sidecar. Execution is a Docker-backed job that can take minutes, so
 * the request only starts it and the caller polls `GET /api/eval/runs/:id`; a second start while the
 * first is in flight is refused instead of silently racing two bundles into one ledger row.
 */
const running = new Map<string, Promise<unknown>>();

function page(raw: string | null, fallback: number, max: number): number {
  if (raw === null || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) fail(400, 'invalid_pagination');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > max) fail(400, 'invalid_pagination');
  return value;
}

function splitParam(raw: string | null): EvalSplit | undefined {
  if (!raw) return undefined;
  if (!(EVAL_SPLITS as readonly string[]).includes(raw)) fail(400, 'eval_invalid_split', 'split');
  return raw as EvalSplit;
}

function statusParam(raw: string | null): EvalTaskStatus | undefined {
  if (!raw) return undefined;
  if (!(EVAL_TASK_STATUSES as readonly string[]).includes(raw)) fail(400, 'eval_invalid_status', 'status');
  return raw as EvalTaskStatus;
}

function candidateStatusParam(raw: string | null): EvalCandidateStatus | undefined {
  if (!raw) return undefined;
  if (!(EVAL_CANDIDATE_STATUSES as readonly string[]).includes(raw)) fail(400, 'eval_invalid_status', 'status');
  return raw as EvalCandidateStatus;
}

function experienceWorkParam(raw: string | null): EvalExperienceWork | undefined {
  if (!raw) return undefined;
  if (!(EVAL_EXPERIENCE_WORK as readonly string[]).includes(raw)) fail(400, 'eval_invalid_work', 'work');
  return raw as EvalExperienceWork;
}

function experienceOutcomeParam(raw: string | null): EvalExperienceOutcome | undefined {
  if (!raw) return undefined;
  if (!(EVAL_EXPERIENCE_OUTCOMES as readonly string[]).includes(raw)) fail(400, 'eval_invalid_outcome', 'outcome');
  return raw as EvalExperienceOutcome;
}

/**
 * Super-admin API for the evaluation task bank and runs. It is platform infrastructure for RSI, so it
 * is deliberately not exposed to project actors; project owners read results through the console later.
 */
export async function evalApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
  options: EvalApiOptions = {},
): Promise<Json | undefined> {

  const path = url.pathname;
  if (path !== '/api/eval' && !path.startsWith('/api/eval/')) return undefined;
  superAdmin(user);

  if (path === '/api/eval/sets') {
    if (method === 'GET') {
      const repositoryId = url.searchParams.get('repository_id') ?? undefined;
      const result = listEvalSets(store, {
        repositoryId,
        offset: page(url.searchParams.get('offset'), 0, 1_000_000),
        limit: page(url.searchParams.get('limit'), 50, 100),
      });
      return result as unknown as Json;
    }
    if (method === 'POST') return createEvalSet(store, input, user.id) as unknown as Json;
    return fail(405, 'method_not_allowed');
  }

  const tasks = setTasksRoute.exec(path);
  if (tasks) {
    if (method === 'GET') {
      return listEvalTasks(store, tasks[1]!, {
        split: splitParam(url.searchParams.get('split')),
        status: statusParam(url.searchParams.get('status')),
        offset: page(url.searchParams.get('offset'), 0, 1_000_000),
        limit: page(url.searchParams.get('limit'), 50, 200),
      }) as unknown as Json;
    }
    if (method === 'POST') return createEvalTask(store, tasks[1]!, input, user.id) as unknown as Json;
    return fail(405, 'method_not_allowed');
  }

  const setRuns = setRunsRoute.exec(path);
  if (setRuns) {
    if (method === 'GET') {
      return listEvalRuns(store, {
        setId: setRuns[1]!,
        offset: page(url.searchParams.get('offset'), 0, 1_000_000),
        limit: page(url.searchParams.get('limit'), 50, 100),
      }) as unknown as Json;
    }
    if (method === 'POST') return createEvalRun(store, { ...(input as Record<string, unknown>), set_id: setRuns[1]! }, user.id) as unknown as Json;
    return fail(405, 'method_not_allowed');
  }

  const setCandidates = setCandidatesRoute.exec(path);
  if (setCandidates) {
    if (method === 'GET') {
      return listEvalCandidates(store, {
        setId: setCandidates[1]!,
        status: candidateStatusParam(url.searchParams.get('status')),
        offset: page(url.searchParams.get('offset'), 0, 1_000_000),
        limit: page(url.searchParams.get('limit'), 50, 200),
      }) as unknown as Json;
    }
    if (method === 'POST') {
      return createEvalCandidate(
        store,
        { ...(input as Record<string, unknown>), set_id: setCandidates[1]! },
        user.id,
        { guard: options.guard },
      ) as unknown as Json;
    }
    return fail(405, 'method_not_allowed');
  }

  if (path === '/api/eval/candidates') {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return listEvalCandidates(store, {
      repositoryId: url.searchParams.get('repository_id') ?? undefined,
      status: candidateStatusParam(url.searchParams.get('status')),
      offset: page(url.searchParams.get('offset'), 0, 1_000_000),
      limit: page(url.searchParams.get('limit'), 50, 200),
    }) as unknown as Json;
  }

  const candidateGate = candidateGateRoute.exec(path);
  if (candidateGate) {
    const candidateId = candidateGate[1]!;
    if (method === 'GET') return { decisions: listEvalGateDecisions(store, candidateId) } as unknown as Json;
    if (method === 'POST') {
      return decideAndRecordEvalGate(store, candidateId, input as Record<string, unknown>, user.id, options.gate ?? sidecarGate()) as unknown as Json;
    }
    return fail(405, 'method_not_allowed');
  }

  const candidateRollback = candidateRollbackRoute.exec(path);
  if (candidateRollback) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    return { candidate: rollbackEvalCandidate(store, candidateRollback[1]!, user.id) } as unknown as Json;
  }

  const gatePromote = gatePromoteRoute.exec(path);
  if (gatePromote) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    return promoteEvalCandidate(store, gatePromote[1]!, input as Record<string, unknown>, user.id) as unknown as Json;
  }

  if (path === '/api/eval/noise-band') {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    const runA = url.searchParams.get('run_a'), runB = url.searchParams.get('run_b');
    if (!runA || !runB) fail(400, 'eval_noise_band_run_required', 'run_a');
    return measureEvalNoiseBand(store, runA as string, runB as string) as unknown as Json;
  }

  const candidate = candidateRoute.exec(path);
  if (candidate) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return getEvalCandidate(store, candidate[1]!) as unknown as Json;
  }

  const set = setRoute.exec(path);
  if (set) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return getEvalSet(store, set[1]!) as unknown as Json;
  }

  if (path === '/api/eval/runs') {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return listEvalRuns(store, {
      repositoryId: url.searchParams.get('repository_id') ?? undefined,
      offset: page(url.searchParams.get('offset'), 0, 1_000_000),
      limit: page(url.searchParams.get('limit'), 50, 100),
    }) as unknown as Json;
  }

  const runResults = runResultsRoute.exec(path);
  if (runResults) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    return recordEvalResult(store, runResults[1]!, input as Record<string, unknown>) as unknown as Json;
  }

  const runFinalize = runFinalizeRoute.exec(path);
  if (runFinalize) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    return finalizeEvalRun(store, runFinalize[1]!, (input as Record<string, unknown>).status, user.id) as unknown as Json;
  }

  const runExecute = runExecuteRoute.exec(path);
  if (runExecute) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    const runId = runExecute[1]!;
    if (running.has(runId)) fail(409, 'eval_run_executing', 'id');
    const execution = executeEvalRun(store, runId, {
      root: options.root ?? evalRunRoot(store),
      runner: options.runner ?? sidecarRunner(),
      timeoutMs: options.timeoutMs ?? evalTimeoutMs(),
    }).finally(() => running.delete(runId));
    // A failed run is already recorded on the ledger row; the call itself must not reject the
    // response that was sent before the sidecar finished.
    execution.catch(() => {});
    running.set(runId, execution);
    return { started: true, run: getEvalRun(store, runId).run } as unknown as Json;
  }

  const runUsage = runUsageRoute.exec(path);
  if (runUsage) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    recordEvalUsage(store, runUsage[1]!, input as Record<string, unknown>);
    return { ok: true } as Json;
  }

  const run = runRoute.exec(path);
  if (run) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return getEvalRun(store, run[1]!) as unknown as Json;
  }

  const budget = budgetRoute.exec(path);
  if (budget) {
    if (method === 'GET') return evalBudgetLimits(store, budget[1]!) as unknown as Json;
    if (method === 'PUT') return setEvalBudgetLimits(store, budget[1]!, input as Record<string, unknown>, user.id) as unknown as Json;
    return fail(405, 'method_not_allowed');
  }

  if (path === '/api/eval/tasks/import') {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    return importEvalTaskFromHistory(store, input, user.id) as unknown as Json;
  }

  const retire = taskRetireRoute.exec(path);
  if (retire) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    return { task: retireEvalTask(store, retire[1]!, user.id) } as unknown as Json;
  }

  const task = taskRoute.exec(path);
  if (task) {
    if (method === 'GET') return getEvalTask(store, task[1]!) as unknown as Json;
    if (method === 'PATCH') return updateEvalTask(store, task[1]!, input as Record<string, unknown>, user.id) as unknown as Json;
    return fail(405, 'method_not_allowed');
  }

  if (path === '/api/eval/experiences') {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return listEvalExperiences(store, {
      repositoryId: url.searchParams.get('repository_id') ?? undefined,
      work: experienceWorkParam(url.searchParams.get('work')),
      outcome: experienceOutcomeParam(url.searchParams.get('outcome')),
      role: url.searchParams.get('role') ?? undefined,
      errorCode: url.searchParams.get('error_code') ?? undefined,
      since: url.searchParams.get('since') ?? undefined,
      until: url.searchParams.get('until') ?? undefined,
      offset: page(url.searchParams.get('offset'), 0, 1_000_000),
      limit: page(url.searchParams.get('limit'), 50, 200),
    }) as unknown as Json;
  }

  if (path === '/api/eval/experiences/sweep') {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    const body = input as Record<string, unknown>;
    return sweepEvalExperiences(store, {
      repositoryId: typeof body.repository_id === 'string' ? String(body.repository_id) : undefined,
      limit: typeof body.limit === 'number' ? Number(body.limit) : undefined,
      actor: user.id,
    }) as unknown as Json;
  }

  if (path === '/api/eval/experiences/summary') {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return evalExperienceSummary(store, {
      repositoryId: url.searchParams.get('repository_id') ?? undefined,
      since: url.searchParams.get('since') ?? undefined,
      until: url.searchParams.get('until') ?? undefined,
    }) as unknown as Json;
  }

  if (path === '/api/eval/experiences/record') {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    const body = input as Record<string, unknown>;
    if (typeof body.task_id !== 'string' || !body.task_id) fail(400, 'eval_invalid_task_id', 'task_id');
    return recordEvalExperience(store, body.task_id as string, { actor: user.id }) as unknown as Json;
  }

  const experience = experienceRoute.exec(path);
  if (experience) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return getEvalExperience(store, experience[1]!) as unknown as Json;
  }

  if (path === '/api/eval/authors') {
    if (method === 'GET') {
      const status = url.searchParams.get('status');
      if (status && !(EVAL_AUTHORING_STATUSES as readonly string[]).includes(status)) fail(400, 'eval_invalid_status', 'status');
      return listEvalAuthoringRuns(store, {
        repositoryId: url.searchParams.get('repository_id') ?? undefined,
        skillId: url.searchParams.get('skill_id') ?? undefined,
        status: status ?? undefined,
        offset: page(url.searchParams.get('offset'), 0, 1_000_000),
        limit: page(url.searchParams.get('limit'), 50, 200),
      }) as unknown as Json;
    }
    if (method === 'POST') return authorEvalCandidate(store, input as unknown as EvalAuthorInput, user.id) as unknown as Promise<Json>;
    return fail(405, 'method_not_allowed');
  }

  const author = authorRoute.exec(path);
  if (author) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return getEvalAuthoringRun(store, author[1]!) as unknown as Json;
  }

  if (path === '/api/eval/loop/run') {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    const body = input as Record<string, unknown>;
    return runEvalLoopCycle(store, {
      repositoryId: typeof body.repository_id === 'string' ? String(body.repository_id) : undefined,
      max: typeof body.max === 'number' ? Number(body.max) : undefined,
      minEpisodes: typeof body.min_episodes === 'number' ? Number(body.min_episodes) : undefined,
      maxPerDay: typeof body.max_per_day === 'number' ? Number(body.max_per_day) : undefined,
      trafficBps: typeof body.traffic_bps === 'number' ? Number(body.traffic_bps) : undefined,
      actor: user.id,
    }) as unknown as Promise<Json>;
  }

  if (path === '/api/eval/cohorts/sweep') {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    const body = input as Record<string, unknown>;
    return sweepEvalCanaries(store, {
      repositoryId: typeof body.repository_id === 'string' ? String(body.repository_id) : undefined,
      limit: typeof body.limit === 'number' ? Number(body.limit) : undefined,
      actor: user.id,
    }) as unknown as Json;
  }

  if (path === '/api/eval/cohorts') {
    if (method === 'GET') {
      const status = url.searchParams.get('status');
      if (status && !['active', 'paused', 'stopped'].includes(status)) fail(400, 'eval_invalid_status', 'status');
      const work = url.searchParams.get('work');
      if (work && !['review', 'development', 'request', 'other'].includes(work)) fail(400, 'eval_invalid_work', 'work');
      return listEvalCohorts(store, {
        repositoryId: url.searchParams.get('repository_id') ?? undefined,
        status: (status ?? undefined) as any,
        work: (work ?? undefined) as any,
        role: url.searchParams.get('role') ?? undefined,
        limit: page(url.searchParams.get('limit'), 50, 200),
      }) as unknown as Json;
    }
    if (method === 'POST') return createEvalCohort(store, input as Record<string, unknown>, user.id) as unknown as Json;
    return fail(405, 'method_not_allowed');
  }

  const cohortAction = cohortActionRoute.exec(path);
  if (cohortAction) {
    const id = cohortAction[1]!, action = cohortAction[2]!;
    if (action === 'report') {
      if (method !== 'GET') return fail(405, 'method_not_allowed');
      return evalCohortReport(store, id) as unknown as Json;
    }
    if (action === 'assignments') {
      if (method !== 'GET') return fail(405, 'method_not_allowed');
      const arm = url.searchParams.get('arm');
      if (arm && !isEvalCohortArm(arm)) fail(400, 'eval_invalid_arm', 'arm');
      return listEvalCohortAssignments(store, id, {
        arm: arm as any,
        offset: page(url.searchParams.get('offset'), 0, 1_000_000),
        limit: page(url.searchParams.get('limit'), 50, 200),
      }) as unknown as Json;
    }
    if (action === 'canaries') {
      if (method !== 'GET') return fail(405, 'method_not_allowed');
      return listEvalCanaryDecisions(store, id, {
        offset: page(url.searchParams.get('offset'), 0, 1_000_000),
        limit: page(url.searchParams.get('limit'), 50, 200),
      }) as unknown as Json;
    }
    if (action === 'canary') {
      if (method !== 'POST') return fail(405, 'method_not_allowed');
      const body = input as Record<string, unknown>;
      const policy: EvalCanaryPolicy = {
        min_samples: body.min_samples as number | undefined,
        min_delta: body.min_delta as number | undefined,
        noise_band: body.noise_band as number | undefined,
        max_failure_increase: body.max_failure_increase as number | undefined,
        max_delivery_drop: body.max_delivery_drop as number | undefined,
        min_new_error_count: body.min_new_error_count as number | undefined,
      };
      const decision = decideAndRecordEvalCanary(store, id, policy, user.id);
      const applied = body.apply === true && !decision.applied_at && (decision.decision === 'promote' || decision.decision === 'rollback')
        ? applyEvalCanaryDecision(store, decision.id, user.id)
        : null;
      return { decision, applied } as unknown as Json;
    }
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    const body = input as Record<string, unknown>;
    return setEvalCohortStatus(store, id, action === 'pause' ? 'paused' : 'stopped', user.id, body.reason) as unknown as Json;
  }

  const canaryApply = canaryApplyRoute.exec(path);
  if (canaryApply) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    return applyEvalCanaryDecision(store, canaryApply[1]!, user.id) as unknown as Json;
  }

  const cohort = cohortRoute.exec(path);
  if (cohort) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return getEvalCohort(store, cohort[1]!) as unknown as Json;
  }

  if (path === '/api/eval/diagnoses') {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    return diagnoseEvalExperiences(store, {
      repositoryId: url.searchParams.get('repository_id') ?? undefined,
      work: experienceWorkParam(url.searchParams.get('work')),
      role: url.searchParams.get('role') ?? undefined,
      since: url.searchParams.get('since') ?? undefined,
      until: url.searchParams.get('until') ?? undefined,
      minCount: url.searchParams.has('min_count') ? page(url.searchParams.get('min_count'), 1, 10_000) : undefined,
      limit: page(url.searchParams.get('limit'), 50, 200),
      scanLimit: url.searchParams.has('scan_limit') ? page(url.searchParams.get('scan_limit'), 5_000, 20_000) : undefined,
    }) as unknown as Json;
  }

  return fail(404, 'not_found');
}

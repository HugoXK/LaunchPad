import { Redactor } from '../../agent/common.js';
import { GitHub, revokeInstallationToken } from '../../github/client.js';
import { postNamedCheckRun } from '../../review/check-run.js';
import type { Store } from '../../storage/database.js';
import { readRepository } from '../../tasks/repo/reads.js';
import { evaluateApproval } from '../engine.js';
import { readApprovalPolicy } from '../storage.js';
import type { ApprovalPolicyDocument } from '../types.js';
import { buildClassifierMessages, classifierEnabled, parseClassifierOutput } from './classifier.js';
import { fetchGateChangedFiles, fetchGateHeadCheckRuns, fetchGatePullRequest, fetchGateReviews, gateApprovalActors, type GatePullRequest } from './collect.js';
import { classifierFailureCategory, createProjectClassifier, GateClassifierUnavailable, type GateClassifierCall } from './model.js';
import { buildGateCheckView, buildGateFailureView, gateConclusion, gateOutcome } from './render.js';
import { gateSignalViews, satisfiedGateSignals } from './signals.js';
import { upsertApprovalGateEvaluation } from './storage.js';
import {
  APPROVAL_GATE_CHECK_NAME,
  toFloorHitRecords,
  type ApprovalGateEvaluationRecord,
  type GateClassifierErrorCategory,
  type GateErrorCategory,
  type GateEvaluation,
  type GateEvaluationFailure,
  type GateSkipReason,
  type GateTriggerSource,
} from './types.js';

export type GateLog = (line: Record<string, unknown>) => void;
const defaultLog: GateLog = line => console.log(JSON.stringify({ scope: 'approval_gate', ...line }));

export interface EvaluateApprovalGateOptions {
  store: Store;
  repositoryId: string;
  prNumber: number;
  trigger: GateTriggerSource;
  /** The head the triggering event reported. When it is not the pull request's current head, nothing is evaluated. */
  eventHeadSha?: string | null;
  /** Injected by tests; otherwise a background installation client is opened for the evaluation. */
  github?: GitHub;
  githubUrl?: string;
  classifierFactory?: (store: Store, repositoryId: string) => Promise<GateClassifierCall>;
  now?: () => number;
  log?: GateLog;
}

export type EvaluateApprovalGateResult = GateEvaluation | { ok: true; skipped: GateSkipReason };

/** What a failure is recorded with; it exists before any GitHub access, unlike the client. */
interface EvaluationFailureContext {
  store: Store;
  repositoryId: string;
  /** Absent when the failure happened before a GitHub client was opened; nothing is then published on the head. */
  github?: GitHub | null;
  trigger: GateTriggerSource;
  policyRevision: number;
  mode: GateEvaluationFailure['mode'];
  nowIso: string;
  log: GateLog;
}

interface EvaluationContext extends EvaluationFailureContext {
  github: GitHub;
}

const normalizedSha = (value: string | null | undefined) => {
  const sha = typeof value === 'string' ? value.toLowerCase() : '';
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
};

function failureRecord(context: EvaluationFailureContext, headSha: string, prNumber: number, errorCategory: GateErrorCategory, checkRunId: number | null): ApprovalGateEvaluationRecord {
  return {
    head_sha: headSha,
    pr_number: prNumber,
    policy_revision: context.policyRevision,
    policy_definitions_version: '',
    mode: context.mode,
    trigger_source: context.trigger,
    outcome: 'evaluation_failed',
    conclusion: 'neutral',
    required_approvals: 0,
    qualifying_approvals: 0,
    missing_approvals: 0,
    would_auto_enqueue: false,
    platform_floor_triggered: false,
    platform_floor_hits: [],
    matched_risk_types: [],
    signals: [],
    missing_signals: [],
    classifier_error_category: null,
    error_category: errorCategory,
    check_run_id: checkRunId,
    evaluated_at: context.nowIso,
  };
}

/**
 * Records a failed evaluation: the check run of the head (when the head is known) says that the evaluation failed and
 * why, and the head's row says the same. Neither write may throw: the result is reported to the caller either way.
 */
async function fail(context: EvaluationFailureContext, errorCategory: GateErrorCategory, headSha: string | null, prNumber: number): Promise<GateEvaluationFailure> {
  context.log({ type: 'approval_gate_failed', repository_id: context.repositoryId, pr_number: prNumber, head_sha: headSha, trigger: context.trigger, error_category: errorCategory });
  let checkRunId: number | null = null;
  const view = buildGateFailureView({ trigger: context.trigger, error_category: errorCategory, policy_revision: context.policyRevision, mode: context.mode });
  // Before the GitHub client exists nothing can be shown on the head; the log and the row carry the failure.
  if (headSha && context.github) {
    try {
      const posted = await postNamedCheckRun(context.github, { checkName: APPROVAL_GATE_CHECK_NAME, headSha, ...view });
      checkRunId = posted.id || null;
    } catch {
      checkRunId = null;
    }
  }
  let record: ApprovalGateEvaluationRecord | null = null;
  if (headSha) {
    record = failureRecord(context, headSha, prNumber, errorCategory, checkRunId);
    try {
      await upsertApprovalGateEvaluation(context.store, context.repositoryId, record);
    } catch {
      record = null;
    }
  }
  return { ok: false, trigger: context.trigger, error_category: errorCategory, policy_revision: context.policyRevision, mode: context.mode, record };
}

async function classify(
  options: EvaluateApprovalGateOptions,
  context: EvaluationContext,
  policyDocument: ApprovalPolicyDocument,
  change: { title: string; files: string[]; changed_file_count?: number },
): Promise<{ matched_risk_type_ids: string[]; classifier_error: boolean; category: GateClassifierErrorCategory | null }> {
  let classifyRiskTypes: GateClassifierCall;
  try {
    classifyRiskTypes = await (options.classifierFactory ?? createProjectClassifier)(context.store, context.repositoryId);
  } catch (error) {
    if (error instanceof GateClassifierUnavailable) return { matched_risk_type_ids: [], classifier_error: true, category: 'model_not_configured' };
    return { matched_risk_type_ids: [], classifier_error: true, category: 'failed' };
  }
  let raw: unknown;
  try {
    raw = await classifyRiskTypes(buildClassifierMessages(policyDocument, change));
  } catch (error) {
    return { matched_risk_type_ids: [], classifier_error: true, category: classifierFailureCategory(error) };
  }
  const parsed = parseClassifierOutput(raw, policyDocument);
  if (!parsed.ok) return { matched_risk_type_ids: [], classifier_error: true, category: 'invalid_output' };
  return {
    matched_risk_type_ids: parsed.matched_risk_type_ids,
    classifier_error: parsed.unknown_risk_type_ids.length > 0,
    category: parsed.unknown_risk_type_ids.length ? 'unknown_risk_type' : null,
  };
}

async function runEvaluation(options: EvaluateApprovalGateOptions, context: EvaluationContext, policyDocument: ApprovalPolicyDocument, eventHeadSha: string | null): Promise<EvaluateApprovalGateResult> {
  const { store, repositoryId, github, trigger } = context;
  const prNumber = options.prNumber;
  let pullRequest: GatePullRequest | null;
  try {
    pullRequest = await fetchGatePullRequest(github, prNumber);
  } catch {
    // The event's own head is the one head a failure can be shown on when the pull request cannot be read.
    return fail(context, 'github_api', eventHeadSha, prNumber);
  }
  if (!pullRequest) return { ok: true, skipped: 'pull_request_missing' };
  const headSha = pullRequest.head_sha;
  if (eventHeadSha && eventHeadSha !== headSha) return { ok: true, skipped: 'stale_head' };
  if (pullRequest.state !== 'open' || pullRequest.merged) return { ok: true, skipped: 'pull_request_closed' };

  let files: string[];
  let reviews: Awaited<ReturnType<typeof fetchGateReviews>>;
  let checkRuns: Awaited<ReturnType<typeof fetchGateHeadCheckRuns>>;
  try {
    [files, reviews, checkRuns] = await Promise.all([
      fetchGateChangedFiles(github, prNumber),
      fetchGateReviews(github, prNumber),
      fetchGateHeadCheckRuns(github, headSha),
    ]);
  } catch {
    return fail(context, 'github_api', headSha, prNumber);
  }

  const approvals = await gateApprovalActors(store, repositoryId, reviews, pullRequest.author_login);
  const signals = gateSignalViews(checkRuns);
  // A policy without risk types never reaches a model: the evaluator then applies the general default.
  const classification = classifierEnabled(policyDocument)
    ? await classify(options, context, policyDocument, {
      title: pullRequest.title,
      files,
      // GitHub's own count: the listing stops at 3000 files and the classifier's input long before that.
      changed_file_count: pullRequest.changed_files || files.length,
    })
    : { matched_risk_type_ids: [], classifier_error: false, category: null };

  const evaluation = evaluateApproval(policyDocument, {
    files,
    matched_risk_type_ids: classification.matched_risk_type_ids,
    classifier_error: classification.classifier_error,
    approvals,
    signals: satisfiedGateSignals(signals),
    author: pullRequest.author_login ?? undefined,
  });
  const view = buildGateCheckView({
    trigger,
    policy_revision: context.policyRevision,
    evaluation,
    signals,
    classifier_error_category: classification.category,
    classifier_not_configured: !classifierEnabled(policyDocument),
  });

  let checkRunId: number;
  try {
    const posted = await postNamedCheckRun(github, { checkName: APPROVAL_GATE_CHECK_NAME, headSha, conclusion: view.conclusion, title: view.title, summary: view.summary });
    checkRunId = posted.id;
    // Without the `checks: write` permission nothing was shown for this head, so the head has no delivered result.
    if (posted.skipped || !checkRunId) return await fail(context, 'check_run_write', headSha, prNumber);
  } catch {
    return fail(context, 'check_run_write', headSha, prNumber);
  }

  const record: ApprovalGateEvaluationRecord = {
    head_sha: headSha,
    pr_number: pullRequest.number,
    policy_revision: context.policyRevision,
    policy_definitions_version: evaluation.definitions_version,
    mode: evaluation.mode,
    trigger_source: trigger,
    outcome: gateOutcome(evaluation),
    conclusion: gateConclusion(evaluation),
    required_approvals: evaluation.required_approvals,
    qualifying_approvals: evaluation.qualifying_approvals,
    missing_approvals: evaluation.missing_approvals,
    would_auto_enqueue: evaluation.would_auto_enqueue,
    platform_floor_triggered: evaluation.floor_triggered,
    platform_floor_hits: toFloorHitRecords(evaluation.floor_hits),
    matched_risk_types: evaluation.matched_risk_types.map(type => ({ id: type.id, source: type.source })),
    signals,
    missing_signals: [...evaluation.missing_signals],
    classifier_error_category: classification.category,
    error_category: null,
    check_run_id: checkRunId,
    evaluated_at: context.nowIso,
  };
  try {
    await upsertApprovalGateEvaluation(store, repositoryId, record);
  } catch {
    return fail(context, 'storage', headSha, prNumber);
  }
  context.log({
    type: 'approval_gate_evaluated',
    repository_id: repositoryId,
    pr_number: pullRequest.number,
    head_sha: headSha,
    trigger,
    outcome: record.outcome,
    conclusion: record.conclusion,
    required_approvals: record.required_approvals,
    missing_approvals: record.missing_approvals,
    missing_signals: record.missing_signals,
    platform_floor_triggered: record.platform_floor_triggered,
    classifier_error_category: classification.category,
    check_run_id: checkRunId,
  });
  return { ok: true, trigger, policy_revision: context.policyRevision, evaluation, signals, classifier_error_category: classification.category, record };
}

/**
 * Evaluates the project's saved approval policy for one pull request head and publishes `launchpad/approval-gate`.
 *
 * A repository without a saved policy, and an event whose head is no longer the pull request's current head, are
 * skipped without a check run and without a row. Every other outcome is published: a result, or a failure with its
 * category. The function never throws.
 */
export async function evaluateApprovalGate(options: EvaluateApprovalGateOptions): Promise<EvaluateApprovalGateResult> {
  const { store, repositoryId, prNumber, trigger } = options;
  const log = options.log ?? defaultLog;
  const nowIso = new Date(options.now?.() ?? Date.now()).toISOString();
  const eventHeadSha = normalizedSha(options.eventHeadSha);
  const githubUrl = options.githubUrl || 'https://api.github.com';
  // Known before anything is read; a failure of the first steps is recorded with it.
  const start: EvaluationFailureContext = { store, repositoryId, trigger, policyRevision: 0, mode: null, nowIso, log };

  let repository: Awaited<ReturnType<typeof readRepository>> | undefined;
  let policy: Awaited<ReturnType<typeof readApprovalPolicy>> | undefined;
  try {
    repository = await readRepository(store, repositoryId);
    // Read before any GitHub access: a repository without a saved policy never opens a client.
    policy = repository ? await readApprovalPolicy(store, repositoryId) : undefined;
  } catch {
    return await fail(start, repository ? 'policy_unreadable' : 'storage', eventHeadSha, prNumber);
  }
  if (!repository) return { ok: true, skipped: 'repository_missing' };
  if (!policy || policy.source !== 'stored') return { ok: true, skipped: 'policy_not_saved' };

  let github = options.github;
  let owned = false;
  if (!github) {
    const client = new GitHub(store, repository, new Redactor(), async () => {}, options.githubUrl);
    client.purpose = 'approval_gate';
    // Low-watermark quota stays reserved for interactive work.
    client.priority = 'background';
    try {
      await client.connect(false, { metadata: 'read', pull_requests: 'read' }, { contents: 'read', checks: 'read' }, false);
    } catch {
      // The installation token may have been minted before a later step of the connection failed; it is not left alive.
      if (client.token) await revokeInstallationToken(githubUrl, client.token).catch(() => false);
      return await fail(start, 'github_api', eventHeadSha, prNumber);
    }
    github = client;
    owned = true;
  }
  const context: EvaluationContext = { ...start, github, policyRevision: policy.active_revision, mode: policy.policy.mode };
  try {
    return await runEvaluation(options, context, policy.policy, eventHeadSha);
  } catch {
    return await fail(context, 'internal', eventHeadSha, prNumber);
  } finally {
    if (owned && github.token) await revokeInstallationToken(githubUrl, github.token).catch(() => false);
  }
}

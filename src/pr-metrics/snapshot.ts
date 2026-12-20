import { fastAll, fastGet } from './repo.js';
import type { Store, Row } from '../storage/database.js';
import {
  DEFAULT_NIGHTLY_CONSECUTIVE_FAILURES_THRESHOLD,
  DEFAULT_NIGHTLY_MIN_DAYS_7D,
  DEFAULT_NIGHTLY_STALE_GAP_HOURS,
  DEFAULT_RELEASE_OVERDUE_DAYS_THRESHOLD,
  DELIVERY_WINDOWS,
  type BackfillJobRow,
  type BackfillPauseReason,
  type ConflictedPrItem,
  type CrossRepoDeliveryRow,
  type CrossRepoDeliverySnapshot,
  type DeliveryBreachItem,
  type DeliveryHealthStatus,
  type DeliveryTimeseriesPoint,
  type DeliveryWindow,
  type HighRiskSource,
  type MergeableState,
  type NightlyWorkflowSnapshot,
  type PublicBoardDeliveryHealth,
  type PublicBoardObservability,
  type RepositoryDeliveryGuardrails,
  type RepositoryDeliverySnapshot,
  type StaleHighRiskPrItem,
} from './types.js';
import { mapBackfillJobRow, mapNightlyHealthRow, readDeliveryHealthRow, safeJsonArray } from './storage.js';
import { findNightlyRegressionCandidates } from './attribution.js';
import { computeReleaseOverdueDays, evaluateNightlyHealthLive } from './nightly-release.js';
import { computeDeliveryObservability } from './observability.js';
import { buildEfficiencyHeadline } from './efficiency.js';
import { hoursBetween, pct, percentile, round1, round2 } from './math.js';
export { percentile } from './math.js';

export function parseDeliveryWindow(raw: string | null | undefined, fallback: DeliveryWindow = '7d'): DeliveryWindow {
  if (raw && (DELIVERY_WINDOWS as readonly string[]).includes(raw)) return raw as DeliveryWindow;
  return fallback;
}

export function inferBackfillPauseReason(
  job: Pick<BackfillJobRow, 'status' | 'last_error'> | null,
): BackfillPauseReason | null {
  if (!job || job.status !== 'paused') return null;
  const err = typeof job.last_error === 'string' ? job.last_error.trim() : '';
  if (!err) return 'yielding';
  if (/^github_rate_limited\b|rate[\s_-]*limit|流控|限流|额度已用完/i.test(err)) return 'rate_limited';
  if (/^github_permission|^github_installation_|^github_token_missing|^github_repository_scope_changed|permission|权限|FORBIDDEN|INSUFFICIENT_SCOPES/i.test(err)) {
    return 'permission';
  }
  return 'retry_wait';
}

export function windowToDays(window: DeliveryWindow): number {
  switch (window) {
    case '7d': return 7;
    case '30d': return 30;
    case '90d': return 90;
    case '180d': return 180;
  }
}

function mergeDurationHours(row: Row): number | null {
  const startIso = (typeof row.ready_for_review_at === 'string' && row.ready_for_review_at)
    ? row.ready_for_review_at
    : String(row.created_at || '');
  const endIso = String(row.merged_at || '');
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  return Math.max(0, (endMs - startMs) / 3_600_000);
}

function approvalWaitHours(row: Row): number | null {
  if (typeof row.first_approved_at !== 'string' || !row.first_approved_at) return null;
  const startIso = (typeof row.ready_for_review_at === 'string' && row.ready_for_review_at)
    ? row.ready_for_review_at
    : String(row.created_at || '');
  const startMs = Date.parse(startIso);
  const approvedMs = Date.parse(row.first_approved_at);
  if (!Number.isFinite(startMs) || !Number.isFinite(approvedMs)) return null;
  return Math.max(0, (approvedMs - startMs) / 3_600_000);
}

function rowFormalApprovals(row: Row): { formal: boolean; human: boolean; ai: boolean } {
  const humanIds = safeJsonArray(row.human_approver_ids);
  const botIds = safeJsonArray(row.bot_approver_ids);
  const human = humanIds.length > 0;
  const ai = botIds.length > 0;
  const formal = Number(row.formal_non_author_approved) === 1 || human || ai;
  return { formal, human, ai };
}

/**
 * Lightweight real-time guardrails snapshot for Workbench and 5s status polls (`Store`-compatible).
 */
export async function getRepositoryDeliveryGuardrails(
  store: Store,
  repositoryId: string,
  nowMs = Date.now(),
): Promise<RepositoryDeliveryGuardrails> {
  const sampledAt = new Date(nowMs).toISOString();
  const health = await readDeliveryHealthRow(store, repositoryId);

  let redDurationHours = 0;
  if (health.main_ci_status === 'broken' && health.main_ci_broken_since) {
    const brokenMs = Date.parse(health.main_ci_broken_since);
    if (Number.isFinite(brokenMs)) redDurationHours = round2(Math.max(0, (nowMs - brokenMs) / 3_600_000));
  }
  const mainCiBreached = health.main_ci_status === 'broken' && redDurationHours > health.main_ci_red_sla_hours;

  const staleItems: StaleHighRiskPrItem[] = [];
  const conflictedItems: ConflictedPrItem[] = [];
  let openNonDraftCount = 0;

  {
    const openRows = await fastAll(store,
      `SELECT pr_number, title, is_bot_pr, author_login, head_ref, mergeable_state,
              created_at, ready_for_review_at, is_high_risk, high_risk_source, high_risk_reasons
       FROM pr_lifecycle_metrics
       WHERE repository_id=? AND state='open' AND is_draft=0
       ORDER BY COALESCE(ready_for_review_at, created_at) ASC`,
      repositoryId,
    );
    openNonDraftCount = openRows.length;
    for (const row of openRows) {
      const readyIso = (typeof row.ready_for_review_at === 'string' && row.ready_for_review_at)
        ? row.ready_for_review_at
        : String(row.created_at || sampledAt);
      const readyMs = Date.parse(readyIso);
      const ageHours = Number.isFinite(readyMs) ? round1(Math.max(0, (nowMs - readyMs) / 3_600_000)) : 0;
      const isHighRisk = Number(row.is_high_risk) === 1;
      const mergeableState = (String(row.mergeable_state || 'unknown') as MergeableState);
      const prNumber = Number(row.pr_number);

      if (isHighRisk && ageHours > health.high_risk_sla_hours) {
        staleItems.push({
          pr_number: prNumber,
          title: String(row.title || ''),
          age_hours: ageHours,
          ready_for_review_at: readyIso,
          high_risk_source: row.high_risk_source ? (String(row.high_risk_source) as HighRiskSource) : null,
          high_risk_reasons: safeJsonArray(row.high_risk_reasons),
          mergeable_state: mergeableState,
          author_login: typeof row.author_login === 'string' ? row.author_login : null,
          head_ref: String(row.head_ref || ''),
          is_bot_pr: Number(row.is_bot_pr) === 1,
        });
      }
      if (mergeableState === 'dirty') {
        conflictedItems.push({
          pr_number: prNumber,
          title: String(row.title || ''),
          age_hours: ageHours,
          is_high_risk: isHighRisk,
          author_login: typeof row.author_login === 'string' ? row.author_login : null,
          head_ref: String(row.head_ref || ''),
          is_bot_pr: Number(row.is_bot_pr) === 1,
        });
      }
    }
  }

  const conflictRatioPct = openNonDraftCount > 0 ? round1((conflictedItems.length / openNonDraftCount) * 100) : 0;
  const conflictBreached = conflictRatioPct > health.conflict_ratio_target_pct;

  return {
    repository_id: repositoryId,
    default_branch: health.default_branch,
    sampled_at: sampledAt,
    main_ci: {
      status: health.main_ci_status,
      broken_since: health.main_ci_broken_since,
      broken_sha: health.main_ci_broken_sha,
      failing_workflows: health.main_ci_failing_workflows,
      last_green_at: health.main_ci_last_green_at,
      last_green_sha: health.main_ci_last_green_sha,
      red_duration_hours: redDurationHours,
      sla_hours: health.main_ci_red_sla_hours,
      breached: mainCiBreached,
    },
    high_risk_stale: {
      count: staleItems.length,
      sla_hours: health.high_risk_sla_hours,
      breached: staleItems.length > 0,
      pr_numbers: staleItems.map(i => i.pr_number),
      items: staleItems,
    },
    open_conflicts: {
      open_non_draft_count: openNonDraftCount,
      conflicted_count: conflictedItems.length,
      conflict_ratio_pct: conflictRatioPct,
      target_pct: health.conflict_ratio_target_pct,
      breached: conflictBreached,
      pr_numbers: conflictedItems.map(i => i.pr_number),
      items: conflictedItems,
    },
  };
}

/**
 * Single source of truth for single-repository PR delivery & quality health metrics.
 * Consumed by Console Overview, Caretaking, ManagementService, Cross-Repo Snapshot, and Public Boards.
 */
export async function getRepositoryDeliverySnapshot(
  store: Store,
  repositoryId: string,
  options: { window?: DeliveryWindow; nowMs?: number } = {},
): Promise<RepositoryDeliverySnapshot> {
  const window = options.window ?? '7d';
  const nowMs = options.nowMs ?? Date.now();
  const sampledAt = new Date(nowMs).toISOString();

  const repoRow = await fastGet(store, 'SELECT id, full_name FROM repositories WHERE id=?', repositoryId);
  const fullName = repoRow ? String(repoRow.full_name) : repositoryId;
  const health = await readDeliveryHealthRow(store, repositoryId);
  const guardrails = await getRepositoryDeliveryGuardrails(store, repositoryId, nowMs);

  const cutoff7d = new Date(nowMs - 7 * 86_400_000).toISOString();
  const cutoff30d = new Date(nowMs - 30 * 86_400_000).toISOString();
  const cutoff180d = new Date(nowMs - 180 * 86_400_000).toISOString();
  const cutoffWindow = new Date(nowMs - windowToDays(window) * 86_400_000).toISOString();

  // Strictly default-branch merged PRs (target_is_default_branch = 1)
  const merged180Rows: Row[] = await fastAll(store,
        `SELECT pr_number, created_at, ready_for_review_at, first_approved_at, merged_at,
                review_rounds, human_approver_ids, bot_approver_ids, formal_non_author_approved,
                changed_files, additions, deletions
         FROM pr_lifecycle_metrics
         WHERE repository_id=? AND state='merged' AND target_is_default_branch=1
           AND merged_at >= ? AND merged_at <= ?
         ORDER BY merged_at ASC`,
        repositoryId,
        cutoff180d,
        sampledAt,
      );

  const merged7dRows = merged180Rows.filter(r => String(r.merged_at) >= cutoff7d);
  const merged30dRows = merged180Rows.filter(r => String(r.merged_at) >= cutoff30d);
  const mergedWindowRows = merged180Rows.filter(r => String(r.merged_at) >= cutoffWindow);
  const baselineRows = merged180Rows.filter(r => String(r.merged_at) < cutoff7d);

  // Quality: reverts & fix-forwards from non-dismissed attributions targeting default-branch merged PRs
  let reverts7d = 0;
  let reverts30d = 0;
  let baselineReverts = 0;
  let fixForward30d = 0;
  let incident30d = 0;

  {
    const attrRows = await fastAll(store,
      `SELECT a.outcome_kind, a.target_pr_number, a.detected_at, m.merged_at
       FROM pr_outcome_attributions a
       INNER JOIN pr_lifecycle_metrics m
         ON m.repository_id = a.repository_id AND m.pr_number = a.target_pr_number
       WHERE a.repository_id=? AND a.confidence != 'manual_dismissed'
         AND m.state='merged' AND m.target_is_default_branch=1
         AND (a.detected_at >= ? OR m.merged_at >= ?)`,
      repositoryId,
      cutoff180d,
      cutoff180d,
    );

    const rev7Set = new Set<number>();
    const rev30Set = new Set<number>();
    const revBaselineSet = new Set<number>();
    const ff30Keys = new Set<string>();
    const inc30Keys = new Set<string>();

    for (const a of attrRows) {
      const kind = String(a.outcome_kind);
      const targetPr = Number(a.target_pr_number);
      const detectedAt = String(a.detected_at || '');
      const mergedAt = String(a.merged_at || '');

      if (kind === 'revert') {
        if (detectedAt >= cutoff7d && detectedAt <= sampledAt) rev7Set.add(targetPr);
        if (detectedAt >= cutoff30d && detectedAt <= sampledAt) rev30Set.add(targetPr);
        if (mergedAt >= cutoff180d && mergedAt < cutoff7d) revBaselineSet.add(targetPr);
      } else if (kind === 'fix_forward') {
        if (detectedAt >= cutoff30d && detectedAt <= sampledAt) ff30Keys.add(`${targetPr}:${detectedAt}`);
      } else if (kind === 'incident_issue' || kind === 'nightly_regression' || kind === 'release_block') {
        if (detectedAt >= cutoff30d && detectedAt <= sampledAt) inc30Keys.add(`${kind}:${targetPr}:${detectedAt}`);
      }
    }

    reverts7d = rev7Set.size;
    reverts30d = rev30Set.size;
    baselineReverts = revBaselineSet.size;
    fixForward30d = ff30Keys.size;
    incident30d = inc30Keys.size;
  }

  const reverts7dRate = merged7dRows.length > 0 ? round2((reverts7d / merged7dRows.length) * 1000) : 0;
  const reverts30dRate = merged30dRows.length > 0 ? round2((reverts30d / merged30dRows.length) * 1000) : 0;
  const baselineRevertRate = baselineRows.length > 0 ? round2((baselineReverts / baselineRows.length) * 1000) : 0;
  const qualityAttention = reverts7d > 0 || reverts30d > 0;
  const qualityBreached = reverts7d > 0 && baselineRevertRate > 0 && reverts7dRate > baselineRevertRate * 2;

  // Velocity: 7d and window merge duration P50 / P90, plus review rounds P95 and approval wait P50
  const durations7d = merged7dRows.map(mergeDurationHours).filter((v): v is number => v !== null);
  const durationsWindow = mergedWindowRows.map(mergeDurationHours).filter((v): v is number => v !== null);
  const roundsWindow = mergedWindowRows.map(r => Number(r.review_rounds || 0));
  const waitApprovalWindow = mergedWindowRows.map(approvalWaitHours).filter((v): v is number => v !== null);

  const p50_7d = percentile(durations7d, 50);
  const p90_7d = percentile(durations7d, 90);
  const p50Window = percentile(durationsWindow, 50);
  const p90Window = percentile(durationsWindow, 90);
  const roundsP95 = percentile(roundsWindow, 95);
  const waitApprovalP50 = percentile(waitApprovalWindow, 50);
  const velocityBreached = p90_7d !== null && p90_7d > health.merge_p90_target_hours;

  // Nightly workflows (all enabled workflows, ordered primary first)
  const nightlyRows = (await fastAll(store,
          'SELECT * FROM repository_nightly_health WHERE repository_id=? AND enabled=1 ORDER BY is_primary DESC, workflow_name ASC',
          repositoryId,
        )).map(mapNightlyHealthRow);

  const nightlySnapshots: NightlyWorkflowSnapshot[] = await Promise.all(nightlyRows.map(async row => {
    const live = await evaluateNightlyHealthLive(store, row, nowMs);
    const candidates = live.consecutive_failures >= 1
      ? await findNightlyRegressionCandidates(store, repositoryId, live.last_success_at, live.last_run_at)
      : [];
    return {
      workflow_path: row.workflow_path,
      workflow_name: row.workflow_name,
      is_primary: row.is_primary,
      enabled: row.enabled,
      ...live,
      regression_candidates: candidates,
    };
  }));
  const primaryNightly = nightlySnapshots.find(w => w.is_primary) ?? nightlySnapshots[0] ?? null;
  const nightlyBreachedCount = nightlySnapshots.filter(w => w.breached).length;

  // Release cadence health
  const releaseOverdueDays = computeReleaseOverdueDays(health, nowMs);
  const releaseBreached = releaseOverdueDays !== null && releaseOverdueDays > DEFAULT_RELEASE_OVERDUE_DAYS_THRESHOLD;

  // Non-author formal approvals (report only, NO breach threshold)
  const countApprovals = (rows: Row[]) => {
    let formal = 0;
    let human = 0;
    let ai = 0;
    let aiOnly = 0;
    let both = 0;
    for (const r of rows) {
      const a = rowFormalApprovals(r);
      if (a.formal) formal++;
      if (a.human) human++;
      if (a.ai) ai++;
      if (a.ai && !a.human) aiOnly++;
      if (a.ai && a.human) both++;
    }
    const total = rows.length;
    return {
      total,
      formal,
      formalRate: total > 0 ? round1((formal / total) * 100) : null,
      human,
      humanRate: total > 0 ? round1((human / total) * 100) : null,
      ai,
      aiRate: total > 0 ? round1((ai / total) * 100) : null,
      aiOnly,
      both,
    };
  };
  const appr7d = countApprovals(merged7dRows);
  const apprWin = countApprovals(mergedWindowRows);

  // Change size reference (never a platform hard gate)
  const sizeLines: number[] = [];
  const sizeFiles: number[] = [];
  for (const r of mergedWindowRows) {
    if (typeof r.additions === 'number' && typeof r.deletions === 'number') {
      sizeLines.push(r.additions + r.deletions);
    }
    if (typeof r.changed_files === 'number') {
      sizeFiles.push(r.changed_files);
    }
  }
  const over200 = sizeLines.length > 0 ? round1((sizeLines.filter(l => l > 200).length / sizeLines.length) * 100) : null;

  // Backfill job status
  const backfillRow = await fastGet(store, 'SELECT * FROM pr_metrics_backfill_jobs WHERE repository_id=?', repositoryId);
  const backfillJob = backfillRow ? mapBackfillJobRow(backfillRow) : null;

  // Assemble structured breach & attention list
  const breaches: DeliveryBreachItem[] = [];
  if (qualityBreached) {
    breaches.push({
      code: 'revert_rate_spike',
      severity: 'breach',
      label: '回滚率越线',
      detail: `近 7 天回滚率 ${reverts7dRate}‰（${reverts7d} 次）超过历史基线 ${baselineRevertRate}‰ 的 2 倍`,
    });
  } else if (qualityAttention) {
    breaches.push({
      code: 'revert_attention',
      severity: 'attention',
      label: '窗口内出现回滚',
      detail: `近 7 天回滚 ${reverts7d} 次（${reverts7dRate}‰），近 30 天回滚 ${reverts30d} 次（${reverts30dRate}‰）`,
    });
  }
  if (velocityBreached && p90_7d !== null) {
    breaches.push({
      code: 'merge_p90_exceeded',
      severity: 'breach',
      label: '合入耗时 P90 越线',
      detail: `近 7 天合入耗时 P90 为 ${p90_7d}h，超过目标 ${health.merge_p90_target_hours}h`,
    });
  }
  for (const wf of nightlySnapshots) {
    if (wf.consecutive_failures_breached) {
      breaches.push({
        code: 'nightly_consecutive_failures',
        severity: 'breach',
        label: `定时回归连红：${wf.workflow_name}`,
        detail: `已连续失败 ${wf.consecutive_failures} 次（阈值 ≥ ${DEFAULT_NIGHTLY_CONSECUTIVE_FAILURES_THRESHOLD} 次）`,
        workflow_path: wf.workflow_path,
      });
    }
    if (wf.stale_gap_breached) {
      breaches.push({
        code: 'nightly_stale_gap',
        severity: 'breach',
        label: `定时回归断跑：${wf.workflow_name}`,
        detail: wf.hours_since_last_run === null
          ? '尚无运行记录'
          : `距上次运行已过 ${wf.hours_since_last_run}h（阈值 > ${DEFAULT_NIGHTLY_STALE_GAP_HOURS}h）`,
        workflow_path: wf.workflow_path,
      });
    }
    if (wf.under_run_7d_breached) {
      breaches.push({
        code: 'nightly_under_run',
        severity: 'breach',
        label: `定时回归漏跑：${wf.workflow_name}`,
        detail: `近 7 天仅运行 ${wf.distinct_days_7d} 天（阈值 < ${DEFAULT_NIGHTLY_MIN_DAYS_7D} 天）`,
        workflow_path: wf.workflow_path,
      });
    }
  }
  if (releaseBreached && releaseOverdueDays !== null) {
    breaches.push({
      code: 'release_overdue',
      severity: 'breach',
      label: '版本发布延期',
      detail: `晚于计划发版 ${releaseOverdueDays} 天（阈值 > ${DEFAULT_RELEASE_OVERDUE_DAYS_THRESHOLD} 天）`,
    });
  }
  if (guardrails.high_risk_stale.breached) {
    breaches.push({
      code: 'high_risk_pr_stale',
      severity: 'breach',
      label: '高风险 PR 滞留超时',
      detail: `${guardrails.high_risk_stale.count} 条高风险敏感开放 PR 滞留超 ${guardrails.high_risk_stale.sla_hours}h`,
    });
  }
  if (guardrails.open_conflicts.breached) {
    breaches.push({
      code: 'conflict_ratio_exceeded',
      severity: 'breach',
      label: '开放 PR 冲突占比越线',
      detail: `${guardrails.open_conflicts.conflicted_count}/${guardrails.open_conflicts.open_non_draft_count}（${guardrails.open_conflicts.conflict_ratio_pct}%）超过 ${guardrails.open_conflicts.target_pct}%`,
    });
  }
  if (guardrails.main_ci.breached) {
    breaches.push({
      code: 'main_ci_red_exceeded',
      severity: 'breach',
      label: '默认分支 CI 持续红灯',
      detail: `${health.default_branch} 已持续红灯 ${guardrails.main_ci.red_duration_hours}h（阈值 > ${guardrails.main_ci.sla_hours}h）`,
    });
  }

  const hasHardBreach = breaches.some(b => b.severity === 'breach');
  const healthStatus: DeliveryHealthStatus = hasHardBreach ? 'breached' : breaches.length > 0 ? 'attention' : 'healthy';

  const observability = await computeDeliveryObservability(store, repositoryId, {
    fromIso: cutoffWindow,
    toIso: sampledAt,
    nowMs,
    defaultBranch: health.default_branch,
  });

  return {
    repository_id: repositoryId,
    full_name: fullName,
    default_branch: health.default_branch,
    window,
    sampled_at: sampledAt,
    health_status: healthStatus,
    breaches,
    settings: {
      merge_p90_target_hours: health.merge_p90_target_hours,
      conflict_ratio_target_pct: health.conflict_ratio_target_pct,
      high_risk_sla_hours: health.high_risk_sla_hours,
      main_ci_red_sla_hours: health.main_ci_red_sla_hours,
      release_cadence_days: health.release_cadence_days,
      next_planned_release_at: health.next_planned_release_at,
      high_risk_patterns: health.high_risk_patterns,
    },
    quality: {
      merged_7d_default: merged7dRows.length,
      merged_30d_default: merged30dRows.length,
      reverts_7d_count: reverts7d,
      reverts_7d_rate_per_1k: reverts7dRate,
      reverts_30d_count: reverts30d,
      reverts_30d_rate_per_1k: reverts30dRate,
      baseline_revert_rate_per_1k: baselineRevertRate,
      fix_forward_30d_count: fixForward30d,
      incident_30d_count: incident30d,
      attention: qualityAttention,
      breached: qualityBreached,
    },
    velocity: {
      merged_7d_count: merged7dRows.length,
      merged_30d_count: merged30dRows.length,
      merged_window_count: mergedWindowRows.length,
      merge_time_p50_hours: p50_7d,
      merge_time_p90_hours: p90_7d,
      merge_time_window_p50_hours: p50Window,
      merge_time_window_p90_hours: p90Window,
      review_rounds_p95: roundsP95,
      wait_for_approval_p50_hours: waitApprovalP50,
      merge_p90_target_hours: health.merge_p90_target_hours,
      breached: velocityBreached,
    },
    nightly: {
      workflows: nightlySnapshots,
      primary: primaryNightly,
      breached_count: nightlyBreachedCount,
      breached: nightlyBreachedCount > 0,
    },
    release: {
      cadence_days: health.release_cadence_days,
      next_planned_release_at: health.next_planned_release_at,
      last_release_tag: health.last_release_tag,
      last_release_at: health.last_release_at,
      overdue_days: releaseOverdueDays,
      overdue_threshold_days: DEFAULT_RELEASE_OVERDUE_DAYS_THRESHOLD,
      breached: releaseBreached,
    },
    guardrails: {
      high_risk_stale: guardrails.high_risk_stale,
      open_conflicts: guardrails.open_conflicts,
      main_ci: guardrails.main_ci,
    },
    formal_approval: {
      report_only: true,
      merged_7d_count: appr7d.total,
      formal_approved_7d_count: appr7d.formal,
      formal_approved_7d_rate_pct: appr7d.formalRate,
      human_approved_7d_count: appr7d.human,
      human_approved_7d_rate_pct: appr7d.humanRate,
      ai_approved_7d_count: appr7d.ai,
      ai_approved_7d_rate_pct: appr7d.aiRate,
      merged_window_count: apprWin.total,
      formal_approved_window_count: apprWin.formal,
      formal_approved_window_rate_pct: apprWin.formalRate,
      human_approved_window_count: apprWin.human,
      human_approved_window_rate_pct: apprWin.humanRate,
      ai_approved_window_count: apprWin.ai,
      ai_approved_window_rate_pct: apprWin.aiRate,
      ai_only_window_count: apprWin.aiOnly,
      both_window_count: apprWin.both,
    },
    change_size_reference: {
      reference_only: true,
      sample_count: sizeLines.length,
      median_changed_lines: percentile(sizeLines, 50),
      over_200_lines_pct: over200,
      median_changed_files: percentile(sizeFiles, 50),
    },
    backfill: backfillJob
      ? {
          status: backfillJob.status,
          pause_reason: inferBackfillPauseReason(backfillJob),
          lookback_days: backfillJob.lookback_days,
          scanned_prs: backfillJob.scanned_prs,
          attributed_outcomes: backfillJob.attributed_outcomes,
          finished_at: backfillJob.finished_at,
          last_error: backfillJob.last_error,
        }
      : {
          status: 'not_started',
          pause_reason: null,
          lookback_days: 180,
          scanned_prs: 0,
          attributed_outcomes: 0,
          finished_at: null,
          last_error: null,
        },
    observability,
  };
}

function weekStartIso(ms: number): string {
  const d = new Date(ms);
  const utcDay = d.getUTCDay();
  const offsetDays = (utcDay + 6) % 7; // Monday = 0
  const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - offsetDays);
  return new Date(monday).toISOString().slice(0, 10);
}

/**
 * Weekly delivery trend timeseries for default-branch merged PRs plus the #42 observability series.
 * Absent samples are returned as null (never 0) so the console can show "无数据".
 */
export async function getRepositoryDeliveryTimeseries(
  store: Store,
  repositoryId: string,
  options: { window?: DeliveryWindow; nowMs?: number } = {},
): Promise<DeliveryTimeseriesPoint[]> {
  const window = options.window ?? '180d';
  const nowMs = options.nowMs ?? Date.now();
  const days = windowToDays(window);
  const startMs = nowMs - days * 86_400_000;
  const startIso = new Date(startMs).toISOString();
  const endIso = new Date(nowMs).toISOString();
  const startDate = startIso.slice(0, 10);
  const endDate = endIso.slice(0, 10);

  interface Bucket {
    merged: Row[];
    opened: Row[];
    closedUnmerged: Row[];
    reverts: Set<number>;
    fixForwards: number;
    ttfr: Array<{ hours: number; feedbackAt: string }>;
    findings: Row[];
    issueCreated: number;
    issueClosed: number;
    issueCloseHours: number[];
    ciRows: Row[];
    dailyOpen: number;
    dailyConflicted: number;
    dailyRows: number;
  }
  const emptyBucket = (): Bucket => ({
    merged: [], opened: [], closedUnmerged: [], reverts: new Set(), fixForwards: 0, ttfr: [],
    findings: [], issueCreated: 0, issueClosed: 0, issueCloseHours: [], ciRows: [],
    dailyOpen: 0, dailyConflicted: 0, dailyRows: 0,
  });
  const bucketMap = new Map<string, Bucket>();
  const firstMondayMs = Date.parse(weekStartIso(startMs) + 'T00:00:00.000Z');
  const lastMondayMs = Date.parse(weekStartIso(nowMs) + 'T00:00:00.000Z');
  for (let cur = firstMondayMs; cur <= lastMondayMs; cur += 7 * 86_400_000) {
    bucketMap.set(new Date(cur).toISOString().slice(0, 10), emptyBucket());
  }
  const weekKeyByDate = new Map<string, string | null>();
  const weekKeyOfIso = (iso: string | null | undefined): string | null => {
    if (!iso) return null;
    const date = iso.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    let key = weekKeyByDate.get(date);
    if (key === undefined) {
      const ms = Date.parse(date + 'T00:00:00.000Z');
      key = Number.isFinite(ms) ? weekStartIso(ms) : null;
      weekKeyByDate.set(date, key);
    }
    return key;
  };
  const bucketOf = (iso: string | null | undefined): Bucket | undefined => {
    const key = weekKeyOfIso(iso);
    if (!key) return undefined;
    let bucket = bucketMap.get(key);
    if (!bucket) {
      bucket = emptyBucket();
      bucketMap.set(key, bucket);
    }
    return bucket;
  };

  const prRows = await fastAll(store,
    `SELECT pr_number, created_at, ready_for_review_at, first_effective_feedback_at,
            first_human_review_at, first_ai_review_at, merged_at, closed_at, state,
            target_is_default_branch, ever_conflicted,
            human_approver_ids, bot_approver_ids, formal_non_author_approved
     FROM pr_lifecycle_metrics
     WHERE repository_id=? AND (
       (created_at >= ? AND created_at <= ?) OR
       (ready_for_review_at >= ? AND ready_for_review_at <= ?) OR
       (merged_at >= ? AND merged_at <= ?) OR
       (closed_at >= ? AND closed_at <= ?)
     )`,
    repositoryId, startIso, endIso, startIso, endIso, startIso, endIso, startIso, endIso,
  );
  const eventRows = await fastAll(store,
    `SELECT pr_number, event_type, actor_github_id, actor_is_bot, meta, occurred_at
     FROM pr_lifecycle_events WHERE repository_id=? AND occurred_at >= ? AND occurred_at <= ?
     ORDER BY occurred_at ASC, seq ASC`,
    repositoryId, startIso, endIso,
  );
  const prRowByNumber = new Map<number, Row>();
  for (const row of prRows) prRowByNumber.set(Number(row.pr_number), row);
  const eventsByPr = new Map<number, Row[]>();
  for (const ev of eventRows) {
    const prNumber = Number(ev.pr_number);
    const list = eventsByPr.get(prNumber);
    if (list) list.push(ev);
    else eventsByPr.set(prNumber, [ev]);
  }
  const feedbackFallback = (prNumber: number): string | null => {
    const row = prRowByNumber.get(prNumber);
    const readyAt = typeof row?.ready_for_review_at === 'string' && row.ready_for_review_at
      ? row.ready_for_review_at
      : (typeof row?.created_at === 'string' ? row.created_at : null);
    let first: string | null = null;
    for (const ev of eventsByPr.get(prNumber) ?? []) {
      const type = String(ev.event_type || '');
      const occurredAt = String(ev.occurred_at || '');
      if (!occurredAt || (readyAt && occurredAt < readyAt)) continue;
      if (first && occurredAt >= first) continue;
      if (type === 'ai_review_completed') { first = occurredAt; continue; }
      if (!['human_review_commented', 'human_changes_requested', 'human_approved'].includes(type)) continue;
      if (Number(ev.actor_is_bot) === 1) continue;
      first = occurredAt;
    }
    return first;
  };
  for (const row of prRows) {
    const state = String(row.state);
    if (typeof row.created_at === 'string') {
      const b = bucketOf(row.created_at);
      if (b) b.opened.push(row);
    }
    if (state === 'closed' && typeof row.closed_at === 'string') {
      const b = bucketOf(row.closed_at);
      if (b) b.closedUnmerged.push(row);
    }
    if (state === 'merged' && typeof row.merged_at === 'string') {
      const b = bucketOf(row.merged_at);
      if (b) b.merged.push(row);
    }
    const readyAt = typeof row.ready_for_review_at === 'string' && row.ready_for_review_at
      ? row.ready_for_review_at
      : (typeof row.created_at === 'string' ? row.created_at : null);
    if (readyAt) {
      const feedbackAt = typeof row.first_effective_feedback_at === 'string' && row.first_effective_feedback_at
        ? row.first_effective_feedback_at
        : feedbackFallback(Number(row.pr_number));
      if (feedbackAt) {
        const h = hoursBetween(readyAt, feedbackAt);
        const b = bucketOf(feedbackAt);
        if (h !== null && b) b.ttfr.push({ hours: h, feedbackAt });
      }
    }
  }

  {
    const attrs = await fastAll(store,
      `SELECT a.outcome_kind, a.target_pr_number, a.detected_at
       FROM pr_outcome_attributions a
       INNER JOIN pr_lifecycle_metrics m
         ON m.repository_id = a.repository_id AND m.pr_number = a.target_pr_number
       WHERE a.repository_id=? AND a.confidence != 'manual_dismissed'
         AND m.state='merged' AND m.target_is_default_branch=1
         AND a.detected_at >= ? AND a.detected_at <= ?`,
      repositoryId, startIso, endIso,
    );
    for (const a of attrs) {
      const b = bucketOf(typeof a.detected_at === 'string' ? a.detected_at : null);
      if (!b) continue;
      const kind = String(a.outcome_kind);
      if (kind === 'revert') b.reverts.add(Number(a.target_pr_number));
      else if (kind === 'fix_forward') b.fixForwards++;
    }
  }

  {
    const findings = await fastAll(store,
      `SELECT actionable, resolved_at, dismissed_at, created_at
       FROM pr_ai_review_findings
       WHERE repository_id=? AND created_at >= ? AND created_at <= ?`,
      repositoryId, startIso, endIso,
    );
    for (const row of findings) {
      const b = bucketOf(typeof row.created_at === 'string' ? row.created_at : null);
      if (b) b.findings.push(row);
    }
  }

  {
    const issueRows = await fastAll(store,
      `SELECT created_at, closed_at
       FROM issue_lifecycle_metrics
       WHERE repository_id=? AND (
         (created_at >= ? AND created_at <= ?) OR (closed_at >= ? AND closed_at <= ?)
       )`,
      repositoryId, startIso, endIso, startIso, endIso,
    );
    for (const row of issueRows) {
      if (typeof row.created_at === 'string') {
        const b = bucketOf(row.created_at);
        if (b) b.issueCreated++;
      }
      if (typeof row.closed_at === 'string' && row.closed_at >= startIso && row.closed_at <= endIso) {
        const b = bucketOf(row.closed_at);
        if (b) {
          b.issueClosed++;
          const h = hoursBetween(typeof row.created_at === 'string' ? row.created_at : null, row.closed_at);
          if (h !== null) b.issueCloseHours.push(h);
        }
      }
    }
  }

  {
    const ciRows = await fastAll(store,
      `SELECT pr_number, head_sha, run_attempt, workflow_key, workflow_name, conclusion, concluded_at, started_at, duration_ms
       FROM pr_gate_ci_runs
       WHERE repository_id=? AND concluded_at >= ? AND concluded_at <= ?`,
      repositoryId, startIso, endIso,
    );
    for (const row of ciRows) {
      const b = bucketOf(typeof row.concluded_at === 'string' ? row.concluded_at : null);
      if (b) b.ciRows.push(row);
    }
  }

  {
    const daily = await fastAll(store,
      `SELECT snapshot_date, open_non_draft, conflicted
       FROM repository_delivery_daily_snapshots
       WHERE repository_id=? AND snapshot_date >= ? AND snapshot_date <= ?`,
      repositoryId, startDate, endDate,
    );
    for (const row of daily) {
      const date = typeof row.snapshot_date === 'string' ? row.snapshot_date.slice(0, 10) : '';
      if (!date) continue;
      const weekKey = weekKeyOfIso(date);
      if (!weekKey) continue;
      const b = bucketMap.get(weekKey);
      if (!b) continue;
      b.dailyRows++;
      b.dailyOpen += Number(row.open_non_draft || 0);
      b.dailyConflicted += Number(row.conflicted || 0);
    }
  }

  const passing = new Set(['success', 'neutral', 'skipped']);
  const keys = [...bucketMap.keys()].sort();
  return keys.map(weekStart => {
    const b = bucketMap.get(weekStart)!;
    const defaultMerged = b.merged.filter(r => Number(r.target_is_default_branch) === 1);
    const durations = defaultMerged.map(mergeDurationHours).filter((v): v is number => v !== null);
    let formal = 0;
    let human = 0;
    let ai = 0;
    let reviewed = 0;
    for (const r of defaultMerged) {
      const a = rowFormalApprovals(r);
      if (a.formal) formal++;
      if (a.human) human++;
      if (a.ai) ai++;
      if (
        (typeof r.first_effective_feedback_at === 'string' && r.first_effective_feedback_at)
        || (typeof r.first_ai_review_at === 'string' && r.first_ai_review_at)
        || (typeof r.first_human_review_at === 'string' && r.first_human_review_at)
      ) reviewed++;
    }
    const mergedCount = defaultMerged.length;
    const revertsCount = b.reverts.size;
    const ttfrHours = b.ttfr.map(t => t.hours);
    const findingsTotal = b.findings.length;
    const findingsResolved = b.findings.filter(f => f.resolved_at != null).length;
    const findingsDismissed = b.findings.filter(f => f.dismissed_at != null).length;
    const everConflicted = defaultMerged.filter(r => Number(r.ever_conflicted) === 1).length;
    let conflictRatio: number | null = null;
    if (b.dailyRows > 0 && b.dailyOpen > 0) conflictRatio = round1((b.dailyConflicted / b.dailyOpen) * 100);
    // CI gate signals for the week.
    let ciFirstPass: number | null = null;
    let ciRerun: number | null = null;
    let ciP50: number | null = null;
    if (b.ciRows.length) {
      const groups = new Map<string, Row[]>();
      for (const r of b.ciRows) {
        const key = r.pr_number != null ? `pr:${r.pr_number}` : `sha:${r.head_sha || ''}`;
        const arr = groups.get(key) ?? [];
        arr.push(r);
        groups.set(key, arr);
      }
      let firstGreen = 0;
      let rerun = 0;
      for (const list of groups.values()) {
        const latest = [...list].sort((x, y) => String(y.concluded_at).localeCompare(String(x.concluded_at)))[0]?.head_sha;
        const latestRows = list.filter(r => String(r.head_sha || '') === String(latest || ''));
        const byWf = new Map<string, Row[]>();
        for (const r of latestRows) {
          const wf = String(r.workflow_key || r.workflow_name || '');
          const arr = byWf.get(wf) ?? [];
          arr.push(r);
          byWf.set(wf, arr);
        }
        let ok = true;
        let hasRerun = false;
        for (const arr of byWf.values()) {
          const firstAttempt = arr.find(r => Number(r.run_attempt || 1) === 1) ?? arr[0]!;
          if (!passing.has(String(firstAttempt.conclusion || '').toLowerCase())) ok = false;
          if (arr.length > 1 || arr.some(r => Number(r.run_attempt || 1) > 1)) hasRerun = true;
        }
        if (byWf.size && ok) firstGreen++;
        if (hasRerun) rerun++;
      }
      ciFirstPass = pct(firstGreen, groups.size);
      ciRerun = pct(rerun, groups.size);
      const ciHours = b.ciRows.map(r => {
        const ms = Number(r.duration_ms);
        return Number.isFinite(ms) && ms > 0 ? ms / 3_600_000 : hoursBetween(
          typeof r.started_at === 'string' ? r.started_at : null,
          typeof r.concluded_at === 'string' ? r.concluded_at : null,
        );
      }).filter((v): v is number => v !== null);
      ciP50 = percentile(ciHours, 50);
    }
    return {
      week_start: weekStart,
      merged_count: mergedCount,
      merge_p50_hours: percentile(durations, 50),
      merge_p90_hours: percentile(durations, 90),
      reverts_count: revertsCount,
      revert_rate_per_1k: mergedCount > 0 ? round2((revertsCount / mergedCount) * 1000) : 0,
      fix_forward_count: b.fixForwards,
      formal_approved_rate_pct: mergedCount > 0 ? round1((formal / mergedCount) * 100) : null,
      human_approved_rate_pct: mergedCount > 0 ? round1((human / mergedCount) * 100) : null,
      ai_approved_rate_pct: mergedCount > 0 ? round1((ai / mergedCount) * 100) : null,
      opened_count: b.opened.length > 0 ? b.opened.length : null,
      closed_unmerged_count: b.closedUnmerged.length > 0 ? b.closedUnmerged.length : null,
      ttfr_p50_hours: percentile(ttfrHours, 50),
      ttfr_p90_hours: percentile(ttfrHours, 90),
      feedback_within_30m_pct: pct(b.ttfr.filter(t => t.hours <= 0.5).length, b.ttfr.length),
      feedback_within_1h_pct: pct(b.ttfr.filter(t => t.hours <= 1).length, b.ttfr.length),
      conflict_ratio_pct: conflictRatio,
      ever_conflicted_rate_pct: pct(everConflicted, mergedCount),
      review_coverage_rate_pct: pct(reviewed, mergedCount),
      bare_merge_rate_pct: pct(mergedCount - reviewed, mergedCount),
      ai_resolution_rate_pct: pct(findingsResolved, findingsTotal),
      ai_dismissed_rate_pct: pct(findingsDismissed, findingsTotal),
      issue_created_count: b.issueCreated > 0 ? b.issueCreated : null,
      issue_closed_count: b.issueClosed > 0 ? b.issueClosed : null,
      issue_close_p50_hours: percentile(b.issueCloseHours, 50),
      ci_first_pass_rate_pct: ciFirstPass,
      ci_rerun_rate_pct: ciRerun,
      ci_duration_p50_hours: ciP50,
    };
  });
}

export interface PrMetricsListItem {
  pr_number: number;
  title: string;
  state: string;
  is_draft: boolean;
  is_bot_pr: boolean;
  author_login: string | null;
  base_ref: string;
  target_is_default_branch: boolean;
  head_ref: string;
  mergeable_state: MergeableState;
  created_at: string;
  ready_for_review_at: string | null;
  merged_at: string | null;
  age_hours: number;
  merge_duration_hours: number | null;
  review_rounds: number;
  ai_review_rounds: number;
  formal_non_author_approved: boolean;
  human_approvals_count: number;
  bot_approvals_count: number;
  is_high_risk: boolean;
  high_risk_stale: boolean;
  high_risk_source: string | null;
  high_risk_reasons: string[];
  is_revert: boolean;
  reverted_by_pr_number: number | null;
  reverted_at: string | null;
  fixed_forward_by_count: number;
  linked_incident_count: number;
  changed_files: number | null;
  additions: number | null;
  deletions: number | null;
}

export async function listRepositoryPrMetrics(
  store: Store,
  repositoryId: string,
  options: { filter?: string; limit?: number; offset?: number; nowMs?: number } = {},
): Promise<{ prs: PrMetricsListItem[]; total: number; limit: number; offset: number }> {
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));

  const nowMs = options.nowMs ?? Date.now();
  const health = await readDeliveryHealthRow(store, repositoryId);
  const staleCutoffIso = new Date(nowMs - health.high_risk_sla_hours * 3_600_000).toISOString();

  const filter = options.filter || 'all';
  const clauses = ['repository_id=?'];
  const args: (string | number)[] = [repositoryId];

  if (filter === 'high_risk_stale') {
    clauses.push("state='open' AND is_draft=0 AND is_high_risk=1 AND COALESCE(ready_for_review_at, created_at) < ?");
    args.push(staleCutoffIso);
  } else if (filter === 'conflicted') {
    clauses.push("state='open' AND is_draft=0 AND mergeable_state='dirty'");
  } else if (filter === 'reverted') {
    clauses.push('reverted_by_pr_number IS NOT NULL');
  } else if (filter === 'fix_forward') {
    clauses.push('fixed_forward_by_count > 0');
  }

  const where = clauses.join(' AND ');
  const totalRow = await fastGet(store, `SELECT count(*) AS total FROM pr_lifecycle_metrics WHERE ${where}`, ...args);
  const rows = await fastAll(store,
    `SELECT * FROM pr_lifecycle_metrics WHERE ${where}
     ORDER BY CASE WHEN state='open' THEN 0 ELSE 1 END ASC, COALESCE(merged_at, updated_at, created_at) DESC
     LIMIT ? OFFSET ?`,
    ...args,
    limit,
    offset,
  );

  const prs: PrMetricsListItem[] = rows.map(r => {
    const readyIso = (typeof r.ready_for_review_at === 'string' && r.ready_for_review_at)
      ? r.ready_for_review_at
      : String(r.created_at);
    const readyMs = Date.parse(readyIso);
    const endMs = r.state === 'open' ? nowMs : Date.parse(String(r.merged_at || r.closed_at || r.updated_at || readyIso));
    const ageHours = Number.isFinite(readyMs) && Number.isFinite(endMs)
      ? round1(Math.max(0, (endMs - readyMs) / 3_600_000))
      : 0;
    const isHighRisk = Number(r.is_high_risk) === 1;
    const isOpenNonDraft = String(r.state) === 'open' && Number(r.is_draft) === 0;
    const botIds = safeJsonArray(r.bot_approver_ids);
    return {
      pr_number: Number(r.pr_number),
      title: String(r.title || ''),
      state: String(r.state),
      is_draft: Number(r.is_draft) === 1,
      is_bot_pr: Number(r.is_bot_pr) === 1,
      author_login: typeof r.author_login === 'string' ? r.author_login : null,
      base_ref: String(r.base_ref || ''),
      target_is_default_branch: Number(r.target_is_default_branch) === 1,
      head_ref: String(r.head_ref || ''),
      mergeable_state: String(r.mergeable_state || 'unknown') as MergeableState,
      created_at: String(r.created_at),
      ready_for_review_at: typeof r.ready_for_review_at === 'string' ? r.ready_for_review_at : null,
      merged_at: typeof r.merged_at === 'string' ? r.merged_at : null,
      age_hours: ageHours,
      merge_duration_hours: String(r.state) === 'merged' ? mergeDurationHours(r) : null,
      review_rounds: Number(r.review_rounds || 0),
      ai_review_rounds: Number(r.ai_review_rounds || 0),
      formal_non_author_approved: Number(r.formal_non_author_approved) === 1,
      human_approvals_count: Number(r.human_approvals_count || 0),
      bot_approvals_count: botIds.length,
      is_high_risk: isHighRisk,
      high_risk_stale: isOpenNonDraft && isHighRisk && ageHours > health.high_risk_sla_hours,
      high_risk_source: typeof r.high_risk_source === 'string' ? r.high_risk_source : null,
      high_risk_reasons: safeJsonArray(r.high_risk_reasons),
      is_revert: Number(r.is_revert) === 1,
      reverted_by_pr_number: r.reverted_by_pr_number == null ? null : Number(r.reverted_by_pr_number),
      reverted_at: typeof r.reverted_at === 'string' ? r.reverted_at : null,
      fixed_forward_by_count: Number(r.fixed_forward_by_count || 0),
      linked_incident_count: Number(r.linked_incident_count || 0),
      changed_files: r.changed_files == null ? null : Number(r.changed_files),
      additions: r.additions == null ? null : Number(r.additions),
      deletions: r.deletions == null ? null : Number(r.deletions),
    };
  });

  return { prs, total: Number(totalRow?.total || 0), limit, offset };
}

/**
 * Aggregates cross-repository daily delivery health snapshot across all authorized enabled repositories.
 */
export async function getCrossRepoDeliverySnapshot(
  store: Store,
  allowedRepoIds: string[] | null,
  options: { window?: DeliveryWindow; onlyBreached?: boolean; includeDisabled?: boolean; nowMs?: number } = {},
): Promise<CrossRepoDeliverySnapshot> {
  const window = options.window ?? '7d';
  const nowMs = options.nowMs ?? Date.now();
  const sampledAt = new Date(nowMs).toISOString();

  const enabledFilter = options.includeDisabled ? '' : 'AND COALESCE(p.enabled, 1) = 1';
  let repoRows: Row[];
  if (allowedRepoIds === null) {
    repoRows = await fastAll(store,
      `SELECT r.id, r.full_name
       FROM repositories r
       LEFT JOIN policies p ON p.repository_id = r.id
       WHERE 1=1 ${enabledFilter}
       ORDER BY lower(r.full_name) ASC`,
    );
  } else if (allowedRepoIds.length === 0) {
    repoRows = [];
  } else {
    const placeholders = allowedRepoIds.map(() => '?').join(',');
    repoRows = await fastAll(store,
      `SELECT r.id, r.full_name
       FROM repositories r
       LEFT JOIN policies p ON p.repository_id = r.id
       WHERE r.id IN (${placeholders}) ${enabledFilter}
       ORDER BY lower(r.full_name) ASC`,
      ...allowedRepoIds,
    );
  }

  const rows: CrossRepoDeliveryRow[] = [];
  const totals = {
    repositories: 0,
    breached: 0,
    attention: 0,
    healthy: 0,
    merged_7d: 0,
    reverts_7d: 0,
    reverts_30d: 0,
    fix_forward_30d: 0,
    high_risk_stale_total: 0,
    open_non_draft_total: 0,
    conflicted_total: 0,
    main_ci_red_repos: 0,
    nightly_breached_repos: 0,
  };

  for (const r of repoRows) {
    const snap = await getRepositoryDeliverySnapshot(store, String(r.id), { window, nowMs });
    const days = windowToDays(window);
    const currentWindow = snap.observability.window;
    const baselineToIso = currentWindow.from;
    const baselineFromIso = new Date(Date.parse(currentWindow.from) - days * 86_400_000).toISOString();
    const baselineObs = await computeDeliveryObservability(store, String(r.id), {
      fromIso: baselineFromIso,
      toIso: baselineToIso,
      nowMs,
      defaultBranch: snap.default_branch,
    });
    const rollbackEscape = snap.quality.breached || snap.quality.attention
      || snap.quality.fix_forward_30d_count > 0 || snap.quality.incident_30d_count > 0;
    const headline = buildEfficiencyHeadline(snap.observability, baselineObs, window, days, { rollbackEscape });
    const breachCount = snap.breaches.filter(b => b.severity === 'breach').length;
    const attentionCount = snap.breaches.filter(b => b.severity === 'attention').length;
    const row: CrossRepoDeliveryRow = {
      repository_id: snap.repository_id,
      full_name: snap.full_name,
      default_branch: snap.default_branch,
      health_status: snap.health_status,
      breach_count: breachCount,
      attention_count: attentionCount,
      breaches: snap.breaches,
      merged_7d: snap.velocity.merged_7d_count,
      merge_p50_hours: snap.velocity.merge_time_p50_hours,
      merge_p90_hours: snap.velocity.merge_time_p90_hours,
      merge_p90_target_hours: snap.velocity.merge_p90_target_hours,
      merge_p90_breached: snap.velocity.breached,
      reverts_7d_count: snap.quality.reverts_7d_count,
      reverts_7d_rate_per_1k: snap.quality.reverts_7d_rate_per_1k,
      reverts_30d_count: snap.quality.reverts_30d_count,
      reverts_30d_rate_per_1k: snap.quality.reverts_30d_rate_per_1k,
      fix_forward_30d_count: snap.quality.fix_forward_30d_count,
      revert_attention: snap.quality.attention,
      revert_breached: snap.quality.breached,
      high_risk_stale_count: snap.guardrails.high_risk_stale.count,
      high_risk_stale_breached: snap.guardrails.high_risk_stale.breached,
      open_non_draft_count: snap.guardrails.open_conflicts.open_non_draft_count,
      conflicted_count: snap.guardrails.open_conflicts.conflicted_count,
      conflict_ratio_pct: snap.guardrails.open_conflicts.conflict_ratio_pct,
      conflict_breached: snap.guardrails.open_conflicts.breached,
      main_ci_status: snap.guardrails.main_ci.status,
      main_ci_red_hours: snap.guardrails.main_ci.red_duration_hours,
      main_ci_breached: snap.guardrails.main_ci.breached,
      nightly_count: snap.nightly.workflows.length,
      nightly_breached_count: snap.nightly.breached_count,
      primary_nightly: snap.nightly.primary
        ? {
            workflow_path: snap.nightly.primary.workflow_path,
            workflow_name: snap.nightly.primary.workflow_name,
            pass_rate_7d: snap.nightly.primary.pass_rate_7d,
            runs_7d_passed: snap.nightly.primary.runs_7d_passed,
            runs_7d_total: snap.nightly.primary.runs_7d_total,
            consecutive_failures: snap.nightly.primary.consecutive_failures,
            distinct_days_7d: snap.nightly.primary.distinct_days_7d,
            hours_since_last_run: snap.nightly.primary.hours_since_last_run,
            breached: snap.nightly.primary.breached,
          }
        : null,
      release_last_tag: snap.release.last_release_tag,
      release_last_at: snap.release.last_release_at,
      release_cadence_days: snap.release.cadence_days,
      release_overdue_days: snap.release.overdue_days,
      release_breached: snap.release.breached,
      formal_approved_rate_pct: snap.formal_approval.formal_approved_7d_rate_pct,
      human_approved_rate_pct: snap.formal_approval.human_approved_7d_rate_pct,
      ai_approved_rate_pct: snap.formal_approval.ai_approved_7d_rate_pct,
      backfill_status: snap.backfill.status,
      headline,
    };

    totals.repositories++;
    if (row.health_status === 'breached') totals.breached++;
    else if (row.health_status === 'attention') totals.attention++;
    else totals.healthy++;
    totals.merged_7d += row.merged_7d;
    totals.reverts_7d += row.reverts_7d_count;
    totals.reverts_30d += row.reverts_30d_count;
    totals.fix_forward_30d += row.fix_forward_30d_count;
    totals.high_risk_stale_total += row.high_risk_stale_count;
    totals.open_non_draft_total += row.open_non_draft_count;
    totals.conflicted_total += row.conflicted_count;
    if (row.main_ci_breached) totals.main_ci_red_repos++;
    if (row.nightly_breached_count > 0) totals.nightly_breached_repos++;

    if (!options.onlyBreached || row.health_status !== 'healthy') {
      rows.push(row);
    }
  }

  // Sort breached repos first, then attention, then alphabetically
  const statusRank: Record<DeliveryHealthStatus, number> = { breached: 0, attention: 1, healthy: 2 };
  rows.sort((a, b) => {
    const r = statusRank[a.health_status] - statusRank[b.health_status];
    if (r !== 0) return r;
    if (a.breach_count !== b.breach_count) return b.breach_count - a.breach_count;
    return a.full_name.localeCompare(b.full_name);
  });

  return { sampled_at: sampledAt, window, totals, repositories: rows };
}

/**
 * Produces a strictly sanitized public-safe delivery health payload for single-repo public boards
 * and multi-repo public Dashboard (`/dashboard/`).
 * Strips private user logins/IDs, internal task/attribution metadata, file path patterns, and secrets.
 */
export function sanitizeDeliverySnapshotForPublicBoard(
  snapshot: RepositoryDeliverySnapshot,
  weeklyTrend: DeliveryTimeseriesPoint[] = [],
): PublicBoardDeliveryHealth {
  const sanitizeNightly = (w: NightlyWorkflowSnapshot) => ({
    workflow_path: w.workflow_path,
    workflow_name: w.workflow_name,
    is_primary: w.is_primary,
    enabled: w.enabled,
    runs_7d_total: w.runs_7d_total,
    runs_7d_passed: w.runs_7d_passed,
    pass_rate_7d: w.pass_rate_7d,
    distinct_days_7d: w.distinct_days_7d,
    consecutive_failures: w.consecutive_failures,
    last_run_id: w.last_run_id,
    last_run_conclusion: w.last_run_conclusion,
    last_run_at: w.last_run_at,
    last_success_at: w.last_success_at,
    last_success_sha: null,
    hours_since_last_run: w.hours_since_last_run,
    consecutive_failures_breached: w.consecutive_failures_breached,
    stale_gap_breached: w.stale_gap_breached,
    under_run_7d_breached: w.under_run_7d_breached,
    breached: w.breached,
    regression_candidates_count: w.regression_candidates.length,
  });

  const workflows = snapshot.nightly.workflows.map(sanitizeNightly);
  const primary = snapshot.nightly.primary ? sanitizeNightly(snapshot.nightly.primary) : null;
  const obs = snapshot.observability;
  const publicObservability: PublicBoardObservability | undefined = obs
    ? {
        definitions_version: obs.definitions_version,
        window: { ...obs.window },
        funnel: JSON.parse(JSON.stringify(obs.funnel)),
        wip: {
          open_total: obs.wip.open_total,
          draft: obs.wip.draft,
          non_draft: obs.wip.non_draft,
          waiting_review: obs.wip.waiting_review,
          waiting_author: obs.wip.waiting_author,
          waiting_ci: obs.wip.waiting_ci,
          conflicted: obs.wip.conflicted,
          aging_buckets: { ...obs.wip.aging_buckets },
        },
        dwell: JSON.parse(JSON.stringify(obs.dwell)),
        conflicts: {
          open_non_draft: obs.conflicts.open_non_draft,
          conflicted: obs.conflicts.conflicted,
          open_conflict_ratio_pct: obs.conflicts.open_conflict_ratio_pct,
          ever_conflicted_merged_samples: obs.conflicts.ever_conflicted_merged_samples,
          ever_conflicted_rate_pct: obs.conflicts.ever_conflicted_rate_pct,
          resolution_count: { ...obs.conflicts.resolution_count },
          hotspots_available: obs.conflicts.hotspots_available,
          hotspots_count: obs.conflicts.hotspots.length,
        },
        quality_review: {
          merged_default_samples: obs.quality_review.merged_default_samples,
          review_coverage_rate_pct: obs.quality_review.review_coverage_rate_pct,
          bare_merge_rate_pct: obs.quality_review.bare_merge_rate_pct,
          bare_merge_count: obs.quality_review.bare_merge_count,
          formal_approved_rate_pct: obs.quality_review.formal_approved_rate_pct,
          human_approved_rate_pct: obs.quality_review.human_approved_rate_pct,
          ai_approved_rate_pct: obs.quality_review.ai_approved_rate_pct,
          short_term_rework_files_count: obs.quality_review.short_term_rework_files.length,
        },
        ai_review: JSON.parse(JSON.stringify(obs.ai_review)),
        issues: JSON.parse(JSON.stringify(obs.issues)),
        ci_gate: JSON.parse(JSON.stringify(obs.ci_gate)),
        ai_roi: {
          non_working_share_pct: obs.ai_roi.non_working_share_pct,
          non_working_samples: obs.ai_roi.non_working_samples,
        },
        notes: [...obs.notes],
      }
    : undefined;

  return {
    schema_version: 1,
    sampled_at: snapshot.sampled_at,
    default_branch: snapshot.default_branch,
    health_status: snapshot.health_status,
    breaches: snapshot.breaches.map(b => ({
      code: b.code,
      severity: b.severity,
      label: b.label,
      detail: b.detail,
      ...(b.workflow_path ? { workflow_path: b.workflow_path } : {}),
    })),
    quality: { ...snapshot.quality },
    velocity: { ...snapshot.velocity },
    nightly: {
      workflows,
      primary,
      breached_count: snapshot.nightly.breached_count,
      breached: snapshot.nightly.breached,
    },
    release: { ...snapshot.release },
    guardrails: {
      high_risk_stale: {
        count: snapshot.guardrails.high_risk_stale.count,
        sla_hours: snapshot.guardrails.high_risk_stale.sla_hours,
        breached: snapshot.guardrails.high_risk_stale.breached,
        pr_numbers: [...snapshot.guardrails.high_risk_stale.pr_numbers],
      },
      open_conflicts: {
        open_non_draft_count: snapshot.guardrails.open_conflicts.open_non_draft_count,
        conflicted_count: snapshot.guardrails.open_conflicts.conflicted_count,
        conflict_ratio_pct: snapshot.guardrails.open_conflicts.conflict_ratio_pct,
        target_pct: snapshot.guardrails.open_conflicts.target_pct,
        breached: snapshot.guardrails.open_conflicts.breached,
        pr_numbers: [...snapshot.guardrails.open_conflicts.pr_numbers],
      },
      main_ci: {
        status: snapshot.guardrails.main_ci.status,
        broken_since: snapshot.guardrails.main_ci.broken_since,
        failing_workflows: [...snapshot.guardrails.main_ci.failing_workflows],
        last_green_at: snapshot.guardrails.main_ci.last_green_at,
        red_duration_hours: snapshot.guardrails.main_ci.red_duration_hours,
        sla_hours: snapshot.guardrails.main_ci.sla_hours,
        breached: snapshot.guardrails.main_ci.breached,
      },
    },
    formal_approval: { ...snapshot.formal_approval },
    change_size_reference: { ...snapshot.change_size_reference },
    ...(publicObservability ? { observability: publicObservability } : {}),
    weekly_trend: weeklyTrend.slice(-12),
  };
}

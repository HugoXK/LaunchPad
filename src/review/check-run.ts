import type { GitHub } from '../github/client.js';
import { HEX40 } from '../github/git-push.js';
import type { ReviewScanResult } from './pre-scan.js';

export const CODE_REVIEW_CHECK_NAME = 'launchpad/code-review';
const MAX_SUMMARY_CHARS = 4000;
const MAX_SCAN_ITEMS = 10;
const MAX_CHECK_RUN_PAGES = 10;

export type ReviewScanSummary = Pick<ReviewScanResult, 'status' | 'findings' | 'truncated' | 'reason'> &
  Partial<Pick<ReviewScanResult, 'changed_files' | 'scanned_files'>>;

export interface CodeReviewCheckInput {
  headSha: string;
  source: 'review' | 'bot';
  scan?: ReviewScanSummary | null;
  actionableFindings?: number;
  totalFindings?: number;
  qaOutcome?: string | null;
}

export interface CodeReviewCheckOutput {
  conclusion: 'success' | 'action_required';
  title: string;
  summary: string;
}

export interface CodeReviewCheckResult extends CodeReviewCheckOutput {
  id: number;
  updated: boolean;
  skipped?: string;
}

const clip = (value: unknown, limit: number): string => {
  const text = String(value ?? '');
  return text.length > limit ? text.slice(0, limit - 1).trimEnd() + '…' : text;
};

/**
 * A deterministic verdict for the `launchpad/code-review` Check Run. Blocking sources are must-fix review findings,
 * high-severity deterministic pre-scan findings (reused from `review_scan`), and — for a Bot PR — internal QA that did
 * not pass. An unavailable pre-scan (missing git cache/base, unverified skips) never blocks a review by itself.
 */
export function codeReviewCheckOutput(input: CodeReviewCheckInput): CodeReviewCheckOutput {
  const scan = input.scan ?? null;
  const scanFindings = Array.isArray(scan?.findings) ? scan!.findings : [];
  const scanIssues = scan?.status === 'issues' || scanFindings.length > 0;
  const actionable = Number.isFinite(Number(input.actionableFindings)) ? Math.max(0, Math.trunc(Number(input.actionableFindings))) : 0;
  const total = Number.isFinite(Number(input.totalFindings)) ? Math.max(0, Math.trunc(Number(input.totalFindings))) : 0;
  const qaOutcome = String(input.qaOutcome ?? '');
  const qaPassed = qaOutcome === 'pass' || qaOutcome === 'pass_with_issues';
  const blocking = actionable > 0 || scanIssues || (input.source === 'bot' && !qaPassed);
  const head = String(input.headSha || '').toLowerCase();
  const lines: string[] = [`提交：\`${head || 'unknown'}\``];

  if (input.source === 'bot') {
    lines.push(`内部独立检视与 QA 验收：${qaPassed ? '通过' : '未通过'}${qaOutcome ? `（${qaOutcome}）` : ''}`);
    lines.push('确定性安全扫描（推送门禁）：通过');
  } else {
    lines.push(`语义检视：${actionable} 条阻塞缺陷，共 ${total} 条发现`);
    if (scan) {
      const counts = [
        typeof scan.changed_files === 'number' ? `变更 ${scan.changed_files} 个文件` : '',
        typeof scan.scanned_files === 'number' ? `扫描 ${scan.scanned_files} 个文件` : '',
      ].filter(Boolean).join('，');
      lines.push(`确定性前置扫描（review_scan）：${String(scan.status || 'unknown')}（${scanFindings.length} 项命中${counts ? `，${counts}` : ''}${scan.reason ? `；原因：${clip(scan.reason, 160)}` : ''}）`);
    } else {
      lines.push('确定性前置扫描（review_scan）：未运行');
    }
  }

  if (scanFindings.length) {
    lines.push('', '扫描命中：');
    for (const finding of scanFindings.slice(0, MAX_SCAN_ITEMS)) {
      lines.push(`- ${clip(`${String(finding.rule || '')} ${String(finding.path || '')}`.trim(), 220)}`);
    }
    if (scanFindings.length > MAX_SCAN_ITEMS || scan?.truncated) {
      lines.push(`- …（其余 ${Math.max(0, scanFindings.length - MAX_SCAN_ITEMS)} 项已省略）`);
    }
  }
  if (actionable > 0) lines.push('', '存在阻塞缺陷：修复并重新检视后会自动更新本检查。');
  if (input.source === 'bot' && !qaPassed) lines.push('', '内部独立检视与 QA 未通过，本检查不会落绿。');

  const title = blocking
    ? (input.source === 'bot' ? '内部检视或 QA 未通过' : '发现阻塞问题')
    : (input.source === 'bot' ? '内部检视与 QA 已通过' : '检视通过：无阻塞缺陷');
  return { conclusion: blocking ? 'action_required' : 'success', title, summary: clip(lines.join('\n'), MAX_SUMMARY_CHARS) };
}

/**
 * Creates or updates one `launchpad/code-review` Check Run for a commit. Existing runs are found by our external_id
 * marker so re-running a review or push for the same head updates that run instead of stacking history.
 */
export async function upsertCodeReviewCheckRun(github: GitHub, input: CodeReviewCheckInput, token?: string): Promise<CodeReviewCheckResult> {
  const headSha = String(input.headSha || '').toLowerCase();
  if (!HEX40.test(headSha)) throw new Error('invalid_check_run_head_sha');
  const output = codeReviewCheckOutput(input);
  const externalId = `${CODE_REVIEW_CHECK_NAME}:${headSha}`;
  let existing: any = null;
  for (let page = 1; page <= MAX_CHECK_RUN_PAGES && !existing; page++) {
    const listed = await github.request(
      'GET',
      github.path(`/commits/${headSha}/check-runs?check_name=${encodeURIComponent(CODE_REVIEW_CHECK_NAME)}&filter=all&per_page=100&page=${page}`),
      undefined,
      false,
      token,
    );
    const runs = Array.isArray(listed?.check_runs) ? listed.check_runs : [];
    existing = runs.find((run: any) => run?.name === CODE_REVIEW_CHECK_NAME && String(run?.external_id ?? '') === externalId) ?? null;
    if (runs.length < 100) break;
  }
  const payload = {
    status: 'completed',
    conclusion: output.conclusion,
    completed_at: new Date().toISOString(),
    output: { title: output.title, summary: output.summary },
  };
  if (existing) {
    const updated = await github.request('PATCH', github.path(`/check-runs/${existing.id}`), payload, false, token);
    return { ...output, id: Number(updated?.id ?? existing.id), updated: true };
  }
  const created = await github.request('POST', github.path('/check-runs'), {
    name: CODE_REVIEW_CHECK_NAME,
    head_sha: headSha,
    external_id: externalId,
    ...payload,
  }, false, token);
  return { ...output, id: Number(created?.id ?? 0), updated: false };
}

/** Posts the check run with the installation's `checks: write` permission, reusing an existing token that has it. */
export async function postCodeReviewCheckRun(github: GitHub, input: CodeReviewCheckInput): Promise<CodeReviewCheckResult> {
  const installation = (github as any).installationPermissions;
  if (installation && typeof installation === 'object' && installation.checks !== 'write') {
    return { ...codeReviewCheckOutput(input), id: 0, updated: false, skipped: 'checks_permission_missing' };
  }
  const permissions = (github as any).permissions && typeof (github as any).permissions === 'object' ? (github as any).permissions : {};
  if (permissions.checks === 'write') return upsertCodeReviewCheckRun(github, input);
  return github.withPermissions({ checks: 'write' }, token => upsertCodeReviewCheckRun(github, input, token));
}

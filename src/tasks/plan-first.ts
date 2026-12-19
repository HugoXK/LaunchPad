import type { Store, Row } from '../storage/database.js';
import { readApprovalPolicy } from '../approval/storage.js';
import { detectPlatformFloor, normalizeRepoPath } from '../approval/floor.js';
import { WALKTHROUGH_FILE_THRESHOLD, WALKTHROUGH_LINE_THRESHOLD } from '../review/walkthrough.js';
import { fail, fields } from '../core/security.js';
import { expr, readTask, updateTask } from './repo/tasks.js';
import { TaskRecords } from './service.js';
import { auditTask, traceEvent } from './trace.js';
import { configuredRedactor } from '../core/redaction.js';

/**
 * Plan-first checkpoint before code changes (#49 S4). Thresholds reuse #44 walkthrough limits plus deterministic
 * protected/security-sensitive paths and high-risk approval risk types. The project setting is stored in the existing
 * `policies.delivery_gates` JSON column, so no migration is needed. Transparent straight-through is the default; in
 * `confirm` mode only high-risk plans pause for a human decision and never auto-continue.
 */
export type PlanFirstMode = 'transparent' | 'confirm';
export const PLAN_FIRST_MODES = ['transparent', 'confirm'] as const;
export const DEFAULT_PLAN_FIRST_MODE: PlanFirstMode = 'transparent';
export const PLAN_FIRST_TIMEOUT_MS = 30 * 60_000;
export const PLAN_FIRST_CONFIRM_CODE = 'plan_first_confirmation';
export const PLAN_FIRST_TIMEOUT_CODE = 'plan_first_timeout';

/**
 * Tools with local workspace or external side effects that stay closed before a plan is accepted in confirm mode.
 * Read-only inspection, submit_plan and report submission remain available. `create_pull_request` is included
 * defensively even though the current Manager entry publishes through push_bot_branch + github_write.
 */
export const PLAN_FIRST_GATED_TOOLS = [
  'write_file', 'run_command', 'push_bot_branch',
  'github_write', 'dispatch_workflow', 'create_pull_request',
  'download_artifact', 'fetch_github_media',
  'post_review', 'rerun_failed_run', 'write_board_data', 'report_development_milestone',
] as const;

/** Deterministic gate check shared by the Manager execute loop and finish validation. */
export function planFirstBlockedTool(name: string, args: any, roles?: Array<{ role_id: string; kind?: string }>): string | null {
  if ((PLAN_FIRST_GATED_TOOLS as readonly string[]).includes(name)) return 'plan_first_required';
  if (name === 'delegate_role' && (args?.role === 'dev' || roles?.find(r => r.role_id === args?.role)?.kind === 'writer')) return 'plan_first_required';
  return null;
}

const SENSITIVE_PREFIXES = [
  '.github/workflows',
  '.launchpad',
  'src/approval',
  'src/identity',
  'src/projects/secret',
  'src/app/auth',
  'src/core/security',
  'src/roles/permissions',
  'src/harness/access',
  'src/tasks/grants',
  'runner/credential-redaction',
] as const;
const SENSITIVE_EXACT = new Set([
  'AGENTS.md', 'CLAUDE.md', '.env', '.env.local',
  'src/app/auth.ts', 'src/core/security.ts',
]);

function hasPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(prefix + '/');
}

export interface PlanFirstPlan {
  understanding: string;
  files: string[];
  estimated_changed_lines: number;
  verification: string[];
  assumptions: string[];
  uncertainties: string[];
  risk_types: string[];
}

export interface PlanFirstAssessment {
  high_risk: boolean;
  changed_files: number;
  estimated_changed_lines: number;
  reasons: string[];
  files: string[];
  risk_types: string[];
}

export interface PlanFirstPlanRecord {
  plan: PlanFirstPlan;
  assessment: PlanFirstAssessment;
  mode: PlanFirstMode;
  accepted: boolean;
  requires_confirmation: boolean;
  created_at: string;
  timeout_at: string | null;
}

export interface PlanFirstDecisionRecord {
  action: 'confirm' | 'adjust' | 'cancel';
  instruction: string | null;
  actor: string;
  at: string;
}

export interface PlanFirstState {
  mode: PlanFirstMode;
  plan: PlanFirstPlanRecord | null;
  decision: PlanFirstDecisionRecord | null;
  accepted: boolean;
  needs_confirmation: boolean;
  adjustment: string | null;
  timed_out: boolean;
  timeout_at: string | null;
}

const plainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

function text(value: unknown, field: string, max: number, errors: string[]): string {
  if (typeof value !== 'string') { errors.push(`${field} must be a string`); return ''; }
  const trimmed = value.trim();
  if (!trimmed) errors.push(`${field} must not be empty`);
  if (trimmed.length > max) errors.push(`${field} must be at most ${max} characters`);
  if (trimmed.includes('\0')) errors.push(`${field} must not contain NUL bytes`);
  return trimmed;
}

function textList(value: unknown, field: string, maxItems: number, maxChars: number, errors: string[], minItems = 0): string[] {
  if (!Array.isArray(value)) { errors.push(`${field} must be an array`); return []; }
  if (value.length < minItems) errors.push(`${field} must have at least ${minItems} items`);
  if (value.length > maxItems) errors.push(`${field} must have at most ${maxItems} items`);
  const out: string[] = [];
  for (const [index, item] of value.slice(0, maxItems + 1).entries()) {
    if (typeof item !== 'string') { errors.push(`${field}[${index}] must be a string`); continue; }
    const trimmed = item.trim();
    if (!trimmed) { errors.push(`${field}[${index}] must not be empty`); continue; }
    if (trimmed.length > maxChars) { errors.push(`${field}[${index}] must be at most ${maxChars} characters`); continue; }
    out.push(trimmed);
  }
  return out;
}

export function validatePlanFirstPlan(raw: unknown): { ok: true; value: PlanFirstPlan } | { ok: false; errors: string[] } {
  if (!plainObject(raw)) return { ok: false, errors: ['plan must be an object'] };
  const allowed = ['understanding', 'files', 'estimated_changed_lines', 'verification', 'assumptions', 'uncertainties', 'risk_types'];
  const errors: string[] = [];
  for (const key of Object.keys(raw)) if (!allowed.includes(key)) errors.push(`${key} is not a supported plan field`);
  const understanding = text(raw.understanding, 'understanding', 4000, errors);
  const filesRaw = Array.isArray(raw.files) ? raw.files : null;
  if (!filesRaw) errors.push('files must be an array');
  const files: string[] = [];
  if (filesRaw) {
    if (filesRaw.length < 1) errors.push('files must have at least 1 item');
    if (filesRaw.length > 100) errors.push('files must have at most 100 items');
    for (const [index, file] of filesRaw.slice(0, 101).entries()) {
      if (typeof file !== 'string') { errors.push(`files[${index}] must be a string`); continue; }
      const normalized = normalizeRepoPath(file);
      if (!normalized) errors.push(`files[${index}] must be a repository-relative path`);
      else if (!files.includes(normalized)) files.push(normalized);
    }
  }
  const lines = raw.estimated_changed_lines;
  if (typeof lines !== 'number' || !Number.isInteger(lines) || lines < 0 || lines > 100000) errors.push('estimated_changed_lines must be an integer between 0 and 100000');
  const verification = textList(raw.verification, 'verification', 12, 1000, errors, 1);
  const assumptions = textList(raw.assumptions ?? [], 'assumptions', 12, 1000, errors);
  const uncertainties = textList(raw.uncertainties ?? [], 'uncertainties', 12, 1000, errors);
  const riskTypes = textList(raw.risk_types ?? [], 'risk_types', 20, 64, errors);
  if (errors.length) return { ok: false, errors: errors.slice(0, 20) };
  return { ok: true, value: { understanding, files: files.slice(0, 100), estimated_changed_lines: lines as number, verification, assumptions, uncertainties, risk_types: riskTypes } };
}

export function planFirstModeFromGates(deliveryGates: unknown): PlanFirstMode {
  try {
    const value = typeof deliveryGates === 'string' ? JSON.parse(deliveryGates) : deliveryGates;
    return (PLAN_FIRST_MODES as readonly string[]).includes(String((value as any)?.plan_first_mode))
      ? String((value as any).plan_first_mode) as PlanFirstMode
      : DEFAULT_PLAN_FIRST_MODE;
  } catch { return DEFAULT_PLAN_FIRST_MODE; }
}

export function planFirstModeFromPolicy(policy: Row | undefined): PlanFirstMode {
  return planFirstModeFromGates(policy?.delivery_gates);
}

/** Code-changing tools stay behind the checkpoint in confirm mode until a human confirm (or an auto-accepted plan). */
export function planFirstGateRequired(capable: boolean, mode: PlanFirstMode, state: PlanFirstState): boolean {
  return capable && mode === 'confirm' && !state.accepted;
}

export function isSecuritySensitivePath(path: string): boolean {
  return SENSITIVE_EXACT.has(path)
    || SENSITIVE_PREFIXES.some(prefix => hasPrefix(path, prefix) || path.startsWith(prefix + '.'))
    || /(?:^|\/)(?:secrets?|credentials?)(?:\.[^/]+)?$/i.test(path)
    || /(?:^|\/)\.env(?:\.[^/]+)?$/i.test(path);
}

/** Deterministic risk assessment of a submitted plan. Unknown declared risk types fail closed as high risk. */
export async function assessPlanFirstPlan(store: Store, repositoryId: string, plan: PlanFirstPlan): Promise<PlanFirstAssessment> {
  const reasons: string[] = [];
  const files = [...new Set(plan.files.map(file => normalizeRepoPath(file)).filter((path): path is string => !!path))];
  if (files.length >= WALKTHROUGH_FILE_THRESHOLD) reasons.push(`changed_files:${files.length}>=${WALKTHROUGH_FILE_THRESHOLD}`);
  if (plan.estimated_changed_lines >= WALKTHROUGH_LINE_THRESHOLD) reasons.push(`changed_lines:${plan.estimated_changed_lines}>=${WALKTHROUGH_LINE_THRESHOLD}`);
  const floor = detectPlatformFloor({ files });
  for (const hit of floor) reasons.push(`protected_path:${hit.risk_type_id}`);
  for (const file of files) if (isSecuritySensitivePath(file)) reasons.push(`sensitive_path:${file}`);
  const stored = await readApprovalPolicy(store, repositoryId);
  const policy = (stored as any)?.policy ?? stored;
  const riskTypes = (Array.isArray((policy as any)?.risk_types) ? (policy as any).risk_types : []) as Array<Record<string, unknown>>;
  const byId = new Map(riskTypes.map(type => [String(type.id), type]));
  const declared = [...new Set(plan.risk_types)];
  const unknown = declared.filter(id => !byId.has(id));
  if (unknown.length) reasons.push(`unknown_risk_type:${unknown.slice(0, 5).join(',')}`);
  const matchedHigh: string[] = [];
  for (const id of declared) {
    const type = byId.get(id);
    if (!type) continue;
    if (Number(type.required_approvals ?? 0) >= 2 || type.auto_enqueue_when_green === false || type.ai_approval_allowed === false) {
      matchedHigh.push(id);
      reasons.push(`high_risk_approval_type:${id}`);
    }
  }
  const uniqueReasons = [...new Set(reasons)];
  return {
    high_risk: uniqueReasons.length > 0,
    changed_files: files.length,
    estimated_changed_lines: plan.estimated_changed_lines,
    reasons: uniqueReasons,
    files,
    risk_types: matchedHigh,
  };
}

/** Latest plan decision state from task history. Human confirm is required only after a high-risk plan in confirm mode. */
export async function readPlanFirstState(store: Store, taskId: string, policy?: Row | undefined): Promise<PlanFirstState> {
  const mode = policy ? planFirstModeFromPolicy(policy) : DEFAULT_PLAN_FIRST_MODE;
  const rows = await store.pg.sql`SELECT id,type,data,created_at FROM task_history
    WHERE task_id=${taskId} AND type IN ('plan_first_plan','plan_first_decision','plan_first_timeout') ORDER BY id`;
  let plan: PlanFirstPlanRecord | null = null;
  let planId = 0;
  let decision: PlanFirstDecisionRecord | null = null;
  let decisionAfterPlan = false;
  let timedOut = false;
  let timedOutAfterPlan = false;
  for (const row of rows) {
    let data: any; try { data = JSON.parse(String(row.data ?? '{}')); } catch { continue; }
    if (row.type === 'plan_first_plan') {
      if (!data?.plan || !data?.assessment) continue;
      plan = data as PlanFirstPlanRecord;
      planId = Number(row.id);
      decision = null;
      decisionAfterPlan = false;
      timedOut = false;
      timedOutAfterPlan = false;
    } else if (row.type === 'plan_first_decision' && plan && Number(row.id) > planId) {
      decision = data as PlanFirstDecisionRecord;
      decisionAfterPlan = true;
      if (decision.action !== 'adjust') { timedOut = false; timedOutAfterPlan = false; }
    } else if (row.type === 'plan_first_timeout' && plan && Number(row.id) > planId) {
      timedOut = true;
      timedOutAfterPlan = true;
    }
  }
  const requiresConfirmation = !!plan?.requires_confirmation;
  const confirmed = decisionAfterPlan && decision?.action === 'confirm';
  const adjusted = decisionAfterPlan && decision?.action === 'adjust';
  const accepted = !!plan && (plan.accepted || confirmed) && !adjusted && !timedOutAfterPlan;
  const needsConfirm = !!plan && requiresConfirmation && !accepted && !adjusted && decision?.action !== 'cancel';
  return {
    mode: plan?.mode ?? mode,
    plan,
    decision,
    accepted,
    needs_confirmation: needsConfirm && !timedOut,
    adjustment: adjusted ? decision?.instruction ?? null : null,
    timed_out: timedOut,
    timeout_at: plan?.timeout_at ?? null,
  };
}

export function planFirstPrompt(mode: PlanFirstMode, state: PlanFirstState): string {
  if (state.adjustment) {
    return `Before changing code on this task, submit a revised plan with submit_plan that incorporates the human adjustment: ${state.adjustment}`;
  }
  if (mode === 'confirm' && !state.accepted) {
    return 'Plan-first is in confirm mode for this project: call submit_plan before modifying code or external state (write_file/run_command/push_bot_branch/github_write/dispatch_workflow/create_pull_request/download_artifact/fetch_github_media/post_review) or delegating a writer role. A plan whose declared files, estimated changed lines, paths or risk types are above the high-risk threshold pauses this task for a human confirm/adjust/cancel decision; no code or external state may change before that decision.';
  }
  return 'Plan-first is in transparent mode: for substantial code changes call submit_plan before modifying code or delegating a writer role so people can see and interrupt the plan; after submitting it you may continue.';
}

export function planFirstTool() {
  return {
    type: 'function',
    function: {
      name: 'submit_plan',
      description: 'Submit the concise implementation plan before changing code on a development task. Include the target understanding, repository-relative files you plan to change, estimated total changed lines, verification plan, key assumptions and uncertainties, and any approval risk_types you already know. In confirm mode, high-risk plans (>=10 files, >=300 changed lines, protected/security-sensitive paths, or high-risk approval risk types) pause for a human confirm/adjust/cancel decision; a human adjustment requires a revised plan.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['understanding', 'files', 'estimated_changed_lines', 'verification'],
        properties: {
          understanding: { type: 'string', description: 'What the task asks for and the chosen approach (<= 4000 chars).' },
          files: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string' }, description: 'Repository-relative files or paths expected to change.' },
          estimated_changed_lines: { type: 'integer', minimum: 0, maximum: 100000, description: 'Estimated total added plus removed lines across all planned files.' },
          verification: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'string' }, description: 'Tests/checks planned to verify the change.' },
          assumptions: { type: 'array', maxItems: 12, items: { type: 'string' }, description: 'Key assumptions.' },
          uncertainties: { type: 'array', maxItems: 12, items: { type: 'string' }, description: 'Open questions or uncertainty.' },
          risk_types: { type: 'array', maxItems: 20, items: { type: 'string' }, description: 'Any project approval risk type ids this change matches.' },
        },
      },
    },
  };
}

/** Human decision on a pending plan. Confirming or adjusting requeues the task; cancelling stops it. */
export async function planFirstCommand(store: Store, user: { id: string }, taskId: string, input: Record<string, unknown>, tick?: () => void | Promise<void>) {
  fields(input as any, ['action', 'instruction']);
  const action = input.action;
  if (action !== 'confirm' && action !== 'adjust' && action !== 'cancel') fail(400, 'invalid_plan_first_action', 'action');
  const decisionAction = action as 'confirm' | 'adjust' | 'cancel';
  const instruction = typeof input.instruction === 'string' ? input.instruction.trim() : '';
  if (action === 'adjust' && !instruction) fail(400, 'plan_first_adjustment_required', 'instruction');
  if (instruction.length > 16000) fail(400, 'invalid_plan_first_instruction', 'instruction');
  if (action !== 'adjust' && instruction) fail(400, 'plan_first_instruction_unexpected', 'instruction');
  const records = new TaskRecords(store);
  const result = await store.pg.transaction(async sql => {
    const task = await readTask(store, taskId, true) as Row | undefined;
    if (!task) fail(404, 'task_not_found');
    const awaiting = (task!.status === 'waiting_coordination' && task!.error_code === PLAN_FIRST_CONFIRM_CODE)
      || (task!.status === 'needs_help' && [PLAN_FIRST_CONFIRM_CODE, PLAN_FIRST_TIMEOUT_CODE].includes(String(task!.error_code ?? '')));
    if (!awaiting) fail(409, 'task_not_awaiting_plan');
    const [policy] = await sql`SELECT delivery_gates FROM policies WHERE repository_id=${String(task!.repository_id)}`;
    const state = await readPlanFirstState(store, String(task!.id), policy as Row | undefined);
    if (!state.plan || !state.plan.requires_confirmation || state.accepted || state.decision?.action === 'cancel') fail(409, 'task_not_awaiting_plan');
    const now = new Date().toISOString();
    const safeInstruction = instruction ? configuredRedactor(store, String(task!.repository_id)).text(instruction) : '';
    await records.history(String(task!.id), 'plan_first_decision', { action: decisionAction, instruction: safeInstruction || null, actor: user.id, at: now } satisfies PlanFirstDecisionRecord);
    await traceEvent(store, String(task!.id), 'intervention', { action: 'plan_first_' + action, ...(safeInstruction ? { instruction: safeInstruction } : {}) }, null, 'user:' + user.id);
    if (action === 'cancel') {
      await updateTask(store, String(task!.id), { status: 'cancelled', claim_token: null, error_code: 'plan_first_cancelled', updated_at: now }, sql => sql`status IN ('waiting_coordination','needs_help')`);
    } else {
      await sql`DELETE FROM task_claims WHERE task_id=${String(task!.id)}`;
      await updateTask(store, String(task!.id), {
        status: 'queued', phase: 'model', error_code: null, claim_token: null, next_run_at: 0,
        attempt: expr(sql => sql`attempt+1`), updated_at: now,
      }, sql => sql`status IN ('waiting_coordination','needs_help')`);
    }
    await auditTask(store, user.id, 'task.plan_first_' + action, String(task!.id), String(task!.repository_id));
    return { ok: true, task_id: String(task!.id), action, status: action === 'cancel' ? 'cancelled' : 'queued' };
  });
  if (action !== 'cancel') await tick?.();
  return result;
}

/** 30-minute confirm timeout: pauses stay parked as needs_help; no plan is ever auto-confirmed. */
export async function sweepPlanFirstTimeouts(store: Store, active: (id: string) => boolean): Promise<void> {
  const now = Date.now();
  const rows = await store.pg.sql`SELECT id,updated_at FROM tasks
    WHERE status='waiting_coordination' AND error_code=${PLAN_FIRST_CONFIRM_CODE}`;
  for (const row of rows) {
    const id = String(row.id);
    if (active(id)) continue;
    const updated = Date.parse(String(row.updated_at ?? ''));
    if (Number.isFinite(updated) && now - updated < PLAN_FIRST_TIMEOUT_MS) continue;
    await store.pg.transaction(async sql => {
      const [task] = await sql`SELECT status,error_code,repository_id FROM tasks WHERE id=${id} FOR UPDATE`;
      if (!task || task.status !== 'waiting_coordination' || task.error_code !== PLAN_FIRST_CONFIRM_CODE) return;
      const changed = await updateTask(store, id, { status: 'needs_help', error_code: PLAN_FIRST_TIMEOUT_CODE, next_run_at: 0, updated_at: new Date(now).toISOString() },
        sql => sql`status='waiting_coordination' AND error_code=${PLAN_FIRST_CONFIRM_CODE}`);
      if (!changed) return;
      await new TaskRecords(store).history(id, 'plan_first_timeout', { timeout_ms: PLAN_FIRST_TIMEOUT_MS, at: new Date(now).toISOString() });
      await traceEvent(store, id, 'plan_first_timeout', { timeout_ms: PLAN_FIRST_TIMEOUT_MS }, null, 'framework');
      await store.notifications.notify('task', id);
      store.audit('framework', 'task.plan_first_timeout', id, task.repository_id === null || task.repository_id === undefined ? null : String(task.repository_id));
    });
  }
}

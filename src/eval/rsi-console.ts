import { oldSql } from '../db/old-sql.js';
import { fail, type Json } from '../core/security.js';
import { superAdmin, repository, type Actor } from '../app/auth.js';
import { requireProjectConfigWrite } from '../projects/service.js';
import type { PlatformSettingKey } from '../app/platform-settings.js';
import type { Store } from '../storage/database.js';

/**
 * Project-level RSI console pilot opt-in and read-only summary (#48 S4).
 *
 * The opt-in lives in the existing `settings` table under a per-repository key and is absent
 * (off) by default: only a super administrator can flip it, every write is audited, and no
 * platform-wide switch is added — the console surface still reuses `eval.task_bank_ui` and
 * `eval.pr_replay`, and the candidate/pairing/promotion APIs keep their own switches.
 *
 * `GET /api/repositories/:id/rsi-console` is readable by super administrators and project
 * administrators (`config.write`) only; ordinary project members get 403. It returns the
 * opt-in state and, while the project is opted in, non-sensitive promotion/rollback summaries
 * and the matching audit rows. It never returns replay reports, per-task pairing outcomes,
 * proposal file contents, expected/observed payloads or model output: those stay behind the
 * super-admin-only surfaces.
 */
export const RSI_CONSOLE_OPT_IN_PREFIX = 'rsi_console.opt_in:';
export const rsiConsoleOptInKey = (repositoryId: string) => `${RSI_CONSOLE_OPT_IN_PREFIX}${repositoryId}` as PlatformSettingKey;

const SUMMARY_LIMIT = 100;
const RSI_AUDIT_ACTIONS = [
  'rsi_console.opt_in',
  'rsi_console.opt_out',
  'skill_candidate.promoted',
  'skill_candidate.rejected',
  'skill_candidate.rolled_back',
  'skill_candidate.withdrawn',
] as const;

interface RsiOptInState {
  enabled: boolean;
  updated_by: string | null;
  updated_at: string | null;
}

function readOptIn(store: Store, repositoryId: string): RsiOptInState {
  const value = store.settings.get(rsiConsoleOptInKey(repositoryId));
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return {
      enabled: value.enabled === true,
      updated_by: typeof value.updated_by === 'string' ? value.updated_by : null,
      updated_at: typeof value.updated_at === 'string' ? value.updated_at : null,
    };
  }
  return { enabled: false, updated_by: null, updated_at: null };
}

function parseDetail(raw: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function numeric(value: unknown): number | null {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(number) ? number : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** Keeps only the gate verdict (and its stable reason code), never cost or per-arm scores. */
function decisionSummary(value: unknown): Json | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const gate = value as Record<string, unknown>;
  if (typeof gate.verdict !== 'string') return null;
  return { verdict: gate.verdict, ...(typeof gate.reason === 'string' ? { reason: gate.reason } : {}) };
}

async function readHistory(store: Store, repositoryId: string): Promise<{ history: Json[]; audit: Json[] }> {
  const events = await oldSql(store.pg).all(
    `SELECT e.id, e.candidate_id, e.event, e.from_status, e.to_status, e.detail, e.actor, e.created_at, c.skill_id
       FROM skill_candidate_events e JOIN skill_candidates c ON c.id = e.candidate_id
      WHERE c.repository_id = ? AND e.event IN ('promoted', 'rolled_back')
      ORDER BY e.created_at DESC, e.seq DESC LIMIT ?`,
    repositoryId, SUMMARY_LIMIT,
  );
  const history = events.map(row => {
    const detail = parseDetail(row.detail);
    const event = String(row.event);
    return {
      id: String(row.id),
      skill_id: String(row.skill_id),
      candidate_id: String(row.candidate_id),
      event,
      from_version: event === 'rolled_back' ? numeric(detail.from_version) : numeric(detail.previous_version),
      to_version: event === 'rolled_back' ? numeric(detail.to_version) : numeric(detail.version),
      version: numeric(detail.version),
      previous_version: numeric(detail.previous_version),
      reason: stringOrNull(detail.reason),
      eval_id: stringOrNull(detail.eval_id),
      decision: decisionSummary(event === 'rolled_back' ? detail.decision : detail.gate),
      actor: String(row.actor),
      created_at: String(row.created_at),
      rolled_back_at: stringOrNull(detail.rolled_back_at),
    } as unknown as Json;
  });
  const placeholders = RSI_AUDIT_ACTIONS.map(() => '?').join(',');
  const auditRows = await oldSql(store.pg).all(
    `SELECT id, seq, user_id, action, resource_id, created_at FROM audit
      WHERE repository_id = ? AND action IN (${placeholders})
      ORDER BY created_at DESC, seq DESC LIMIT ?`,
    repositoryId, ...RSI_AUDIT_ACTIONS, SUMMARY_LIMIT,
  );
  const audit = auditRows.map(row => ({
    id: String(row.id),
    seq: numeric(row.seq),
    user_id: String(row.user_id),
    action: String(row.action),
    resource_id: String(row.resource_id),
    created_at: String(row.created_at),
  })) as unknown as Json[];
  return { history, audit };
}

/**
 * Mounted as:
 *  - `GET  /api/repositories/:id/rsi-console`         opt-in state + non-sensitive RSI summary (super admin / project admin)
 *  - `POST /api/repositories/:id/rsi-console/opt-in`  project pilot opt-in toggle (super admin only, audited)
 */
export async function rsiConsoleApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
): Promise<Json | undefined> {
  const match = /^\/api\/repositories\/([^/]+)\/rsi-console(?:\/(opt-in))?$/.exec(url.pathname);
  if (!match) return undefined;
  const repositoryId = match[1]!;
  if (match[2] === 'opt-in') {
    superAdmin(user);
    repository(store, user, repositoryId);
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    if (Object.keys(input).some(key => key !== 'enabled')) fail(400, 'unknown_field');
    if (typeof input.enabled !== 'boolean') fail(400, 'invalid_rsi_opt_in', 'enabled');
    const enabled: boolean = input.enabled === true;
    const updatedAt = new Date().toISOString();
    const optIn = { enabled, updated_by: user.id, updated_at: updatedAt };
    await store.settings.set(rsiConsoleOptInKey(repositoryId), optIn, user.id);
    store.audit(user.id, enabled ? 'rsi_console.opt_in' : 'rsi_console.opt_out', rsiConsoleOptInKey(repositoryId), repositoryId);
    return { repository_id: repositoryId, opt_in: optIn } as unknown as Json;
  }
  repository(store, user, repositoryId);
  requireProjectConfigWrite(user, repositoryId);
  if (method !== 'GET') return fail(405, 'method_not_allowed');
  const optIn = readOptIn(store, repositoryId);
  if (!optIn.enabled) return { repository_id: repositoryId, opt_in: optIn, history: [], audit: [] } as unknown as Json;
  const { history, audit } = await readHistory(store, repositoryId);
  return { repository_id: repositoryId, opt_in: optIn, history, audit } as unknown as Json;
}

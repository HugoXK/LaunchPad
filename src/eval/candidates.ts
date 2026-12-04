import type { Row, Store } from '../storage/database.js';
import { fail, randomId } from '../core/security.js';
import {
  EVAL_DEFAULT_SCOPE,
  evalScope,
  guardChanges,
  parseScopeChanges,
  sidecarGuard,
  type EvalGuardRunner,
  type EvalScope,
  type ScopeChange,
  type ScopeViolation,
} from './scope.js';
import type { EvalCandidateStatus } from './storage.js';

const nowIso = () => new Date().toISOString();

export interface EvalCandidateView {
  id: string;
  set_id: string;
  repository_id: string;
  skill_id: string | null;
  parent_version: number;
  candidate_version: number;
  status: EvalCandidateStatus;
  /** The frozen Scope the diff was judged against; CO-RSI's `ScopeGuard` produced the verdict. */
  scope: EvalScope;
  changes: ScopeChange[];
  violations: ScopeViolation[];
  rationale: string | null;
  created_at: string;
  created_by: string | null;
}

export interface EvalCandidateInput {
  set_id?: unknown;
  skill_id?: unknown;
  parent_version?: unknown;
  candidate_version?: unknown;
  scope?: unknown;
  changes?: unknown;
  rationale?: unknown;
}

/** Injected in tests; production asks the pinned CO-RSI sidecar. */
export interface EvalCandidateOptions {
  guard?: EvalGuardRunner;
}

function parseJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function storedScope(row: Row): EvalScope {
  const raw = parseJson(row.scope);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { editable: [], readonly: [], no_access: [...EVAL_DEFAULT_SCOPE.no_access] };
  }
  const value = raw as Record<string, unknown>;
  const list = (item: unknown): string[] => Array.isArray(item) ? item.filter((path): path is string => typeof path === 'string') : [];
  return { editable: list(value.editable), readonly: list(value.readonly), no_access: list(value.no_access) };
}

function storedArray<T>(row: Row, column: string): T[] {
  const raw = parseJson(row[column]);
  return Array.isArray(raw) ? raw as T[] : [];
}

function nonNegativeVersion(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) fail(400, 'eval_invalid_' + field, field);
  return Number(value);
}

export function toEvalCandidateView(row: Row): EvalCandidateView {
  return {
    id: String(row.id),
    set_id: String(row.set_id),
    repository_id: String(row.repository_id),
    skill_id: row.skill_id == null ? null : String(row.skill_id),
    parent_version: Number(row.parent_version),
    candidate_version: Number(row.candidate_version),
    status: String(row.status) as EvalCandidateStatus,
    scope: storedScope(row),
    changes: storedArray<ScopeChange>(row, 'changes'),
    violations: storedArray<ScopeViolation>(row, 'violations'),
    rationale: row.rationale == null ? null : String(row.rationale),
    created_at: String(row.created_at),
    created_by: row.created_by == null ? null : String(row.created_by),
  };
}

/**
 * Records one candidate snapshot and asks CO-RSI's Scope guard to admit or reject it.
 *
 * `no_change` never enters evaluation, `rejected` keeps the full violation report, and only a diff
 * that the kernel classifies as entirely editable becomes `validated`. A guard that cannot answer
 * fails the request: an unverified diff must never be treated as in scope.
 */
export async function createEvalCandidate(
  store: Store,
  input: EvalCandidateInput,
  actor: string,
  options: EvalCandidateOptions = {},
): Promise<EvalCandidateView> {
  if (typeof input.set_id !== 'string' || !input.set_id) fail(400, 'eval_invalid_set_id', 'set_id');
  const setId = input.set_id as string;
  const set = store.get('SELECT repository_id FROM eval_sets WHERE id=?', setId);
  if (!set) fail(404, 'eval_set_not_found', 'set_id');
  const repositoryId = String(set!.repository_id);

  let skillId: string | null = null;
  if (input.skill_id !== undefined && input.skill_id !== null) {
    if (typeof input.skill_id !== 'string' || !input.skill_id) fail(400, 'eval_invalid_skill_id', 'skill_id');
    skillId = input.skill_id as string;
    if (!store.get('SELECT 1 FROM skills WHERE id=? AND repository_id=?', skillId, repositoryId)) {
      fail(404, 'skill_not_found', 'skill_id');
    }
  }

  // A first candidate for a skill has no parent yet; 0 keeps the chain explicit.
  const parentVersion = input.parent_version === undefined
    ? 0
    : nonNegativeVersion(input.parent_version, 'parent_version');
  const candidateVersion = input.candidate_version === undefined
    ? parentVersion + 1
    : nonNegativeVersion(input.candidate_version, 'candidate_version');
  if (candidateVersion !== parentVersion + 1) fail(400, 'eval_invalid_candidate_version', 'candidate_version');
  if (skillId) {
    // The parent must be a real version, and the candidate must be the immediate next one. A typo or a stale
    // producer would otherwise leave a comparison/rollback pointing at a baseline that does not exist.
    const latest = Number(store.get('SELECT latest_version FROM skills WHERE id=?', skillId)?.latest_version ?? 0);
    if (parentVersion !== latest) fail(400, 'eval_candidate_parent_stale', 'parent_version', { latest });
  }

  const scope = evalScope(input.scope, 'scope');
  const changes = parseScopeChanges(input.changes, 'changes');
  const verdict = changes.length === 0
    ? { ok: true, violations: [] }
    : await guardChanges(options.guard ?? sidecarGuard(), scope, changes);
  const status: EvalCandidateStatus = changes.length === 0
    ? 'no_change'
    : verdict.violations.length ? 'rejected' : 'validated';

  let rationale: string | null = null;
  if (input.rationale !== undefined && input.rationale !== null) {
    if (typeof input.rationale !== 'string' || !input.rationale.trim() || input.rationale.length > 4_000 || input.rationale.includes('\0')) {
      fail(400, 'eval_invalid_rationale', 'rationale');
    }
    rationale = (input.rationale as string).trim();
  }

  const id = randomId();
  store.transaction(() => {
    store.run(
      `INSERT INTO eval_candidates(id,set_id,repository_id,skill_id,parent_version,candidate_version,status,scope,changes,violations,rationale,created_at,created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, setId, repositoryId, skillId, parentVersion, candidateVersion, status,
      JSON.stringify(scope), JSON.stringify(changes), JSON.stringify(verdict.violations),
      rationale, nowIso(), actor,
    );
    store.audit(actor, 'eval.candidate_created', id + ':' + status, repositoryId);
  });
  return toEvalCandidateView(store.get('SELECT * FROM eval_candidates WHERE id=?', id)!);
}

export function getEvalCandidate(store: Store, id: string): EvalCandidateView {
  const row = store.get('SELECT * FROM eval_candidates WHERE id=?', id);
  if (!row) fail(404, 'eval_candidate_not_found', 'id');
  return toEvalCandidateView(row!);
}

export function listEvalCandidates(
  store: Store,
  options: { setId?: string; repositoryId?: string; status?: string; offset?: number; limit?: number } = {},
): { candidates: EvalCandidateView[]; total: number; next_offset: number | null } {
  if (options.setId && !store.get('SELECT 1 FROM eval_sets WHERE id=?', options.setId)) fail(404, 'eval_set_not_found', 'set_id');
  if (options.repositoryId && !store.get('SELECT 1 FROM repositories WHERE id=?', options.repositoryId)) fail(404, 'repository_not_found', 'repository_id');
  const clauses: string[] = [];
  const args: string[] = [];
  if (options.setId) { clauses.push('set_id=?'); args.push(options.setId); }
  if (options.repositoryId) { clauses.push('repository_id=?'); args.push(options.repositoryId); }
  if (options.status) { clauses.push('status=?'); args.push(options.status); }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const total = Number(store.get(`SELECT count(*) n FROM eval_candidates ${where}`, ...args)?.n ?? 0);
  const candidates = store.all(
    `SELECT * FROM eval_candidates ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    ...args, limit, offset,
  ).map(toEvalCandidateView);
  return { candidates, total, next_offset: offset + candidates.length < total ? offset + candidates.length : null };
}

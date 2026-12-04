import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail } from '../core/security.js';
import { isCanonicalBundlePath } from './storage.js';

/**
 * The Scope a candidate or run may change, in CO-RSI's own three-list shape.
 *
 * LaunchPad never re-derives glob semantics here: `editable` / `readonly` / `no_access` are passed to
 * the pinned kernel's `ScopeGuard`, and only its verdict decides whether a candidate is admitted.
 * Local validation exists to reject malformed requests early, not to authorise a change.
 */
export interface EvalScope {
  editable: string[];
  readonly: string[];
  no_access: string[];
}

export const EVAL_DEFAULT_SCOPE = {
  editable: ['AGENTS.md', 'skills/**'],
  readonly: [],
  no_access: ['components.yaml', '.git/**', 'node_modules/**'],
} as const;

export const EVAL_SCOPE_RULES_MAX = 64;

/**
 * Mirror CO-RSI's own rule validation so a bad rule fails here with a field name instead of a Python
 * traceback. The kernel escapes every character except `*` and expands a whole-segment `**`, so `?`
 * and `[` are literals, not wildcards.
 */
function assertScopeRule(rule: string, field: string): void {
  if (rule.length > 400 || /[\\:\0]/.test(rule) || rule.startsWith('/')) fail(400, 'eval_invalid_scope', field);
  if (rule.split('/').some(part => part === '' || part === '.' || part === '..')) fail(400, 'eval_invalid_scope', field);
  if (rule.split('/').some(part => part.includes('**') && part !== '**')) fail(400, 'eval_invalid_scope', field);
}

export const CHANGE_KINDS = ['added', 'modified', 'deleted'] as const;
export type ChangeKind = typeof CHANGE_KINDS[number];

export interface ScopeChange {
  path: string;
  change: ChangeKind;
}

export interface ScopeViolation extends ScopeChange {
  access: string;
  rule: string | null;
}

export interface ScopeVerdict {
  ok: boolean;
  violations: ScopeViolation[];
}

export type EvalGuardRunner = (request: { scope: EvalScope; changes: ScopeChange[] }) => Promise<ScopeVerdict>;

const RSI_HOME = fileURLToPath(new URL('../../rsi', import.meta.url));
const DEFAULT_GUARD_TIMEOUT_MS = 30_000;

function scopeRules(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > EVAL_SCOPE_RULES_MAX) fail(400, 'eval_invalid_scope', field);
  const rules: string[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== 'string' || !item || item.length > 400 || item.includes('\0')) fail(400, 'eval_invalid_scope', field);
    const rule = item as string;
    assertScopeRule(rule, field);
    rules.push(rule);
  }
  return rules;
}

/** Validate one Scope object, defaulting each list the way a run target does. */
export function evalScope(value: unknown, field = 'scope'): EvalScope {
  if (value !== undefined && (typeof value !== 'object' || value === null || Array.isArray(value))) {
    fail(400, 'eval_invalid_scope', field);
  }
  const input = (value ?? {}) as Record<string, unknown>;
  if (Object.keys(input).some(key => !['editable', 'readonly', 'no_access'].includes(key))) {
    fail(400, 'eval_invalid_scope', field);
  }
  const scope: EvalScope = {
    editable: scopeRules(input.editable ?? EVAL_DEFAULT_SCOPE.editable, `${field}.editable`),
    readonly: scopeRules(input.readonly, `${field}.readonly`),
    no_access: scopeRules(input.no_access ?? EVAL_DEFAULT_SCOPE.no_access, `${field}.no_access`),
  };
  if (!scope.editable.length) fail(400, 'eval_invalid_scope', `${field}.editable`);
  for (const [left, right] of [['editable', 'readonly'], ['editable', 'no_access'], ['readonly', 'no_access']] as const) {
    const overlap = scope[left].filter(rule => scope[right].includes(rule));
    if (overlap.length) fail(400, 'eval_invalid_scope', field, { overlap });
  }
  return scope;
}

export function parseScopeChanges(value: unknown, field = 'changes'): ScopeChange[] {
  if (!Array.isArray(value) || value.length > 5_000) fail(400, 'eval_invalid_changes', field);
  const changes: ScopeChange[] = [];
  const seen = new Set<string>();
  for (const item of value as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail(400, 'eval_invalid_changes', field);
    const row = item as Record<string, unknown>;
    if (Object.keys(row).some(key => !['path', 'change'].includes(key))) fail(400, 'eval_invalid_changes', field);
    const path = row.path, kind = row.change;
    if (typeof path !== 'string' || !isCanonicalBundlePath(path)) fail(400, 'eval_invalid_changes', field);
    if (typeof kind !== 'string' || !(CHANGE_KINDS as readonly string[]).includes(kind)) {
      fail(400, 'eval_invalid_changes', field);
    }
    if (seen.has(path as string)) fail(400, 'eval_invalid_changes', field);
    seen.add(path as string);
    changes.push({ path: path as string, change: kind as ChangeKind });
  }
  return changes;
}

/** Sanitize a verdict coming back over the process boundary before it reaches the ledger. */
function scopeVerdict(value: unknown, changes: ScopeChange[]): ScopeVerdict {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(502, 'eval_scope_invalid');
  const input = value as Record<string, unknown>;
  if (typeof input.ok !== 'boolean' || !Array.isArray(input.violations)) fail(502, 'eval_scope_invalid');
  const byPath = new Map(changes.map(change => [change.path, change]));
  const violations: ScopeViolation[] = [];
  for (const item of input.violations as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail(502, 'eval_scope_invalid');
    const row = item as Record<string, unknown>;
    const change = typeof row.path === 'string' ? byPath.get(row.path) : undefined;
    const access = row.access;
    if (!change || typeof access !== 'string' || access.length > 40) fail(502, 'eval_scope_invalid');
    violations.push({
      path: (change as ScopeChange).path,
      change: (change as ScopeChange).change,
      access: access as string,
      rule: typeof row.rule === 'string' && row.rule.length <= 400 ? row.rule : null,
    });
  }
  if (input.ok !== (violations.length === 0)) fail(502, 'eval_scope_invalid');
  return { ok: input.ok as boolean, violations };
}

/**
 * Ask CO-RSI's `ScopeGuard` about a candidate diff. A missing or broken sidecar fails the request
 * (503) instead of silently treating the change as allowed.
 */
export async function guardChanges(
  runner: EvalGuardRunner,
  scope: EvalScope,
  changes: ScopeChange[],
): Promise<ScopeVerdict> {
  let verdict: unknown;
  try {
    verdict = await runner({ scope, changes });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    fail(503, 'eval_scope_unavailable', undefined, { reason: message.slice(0, 500) });
  }
  return scopeVerdict(verdict, changes);
}

/** Default guard: `python -m launchpad_rsi scope --request`, never a local glob implementation. */
export function sidecarGuard(env = process.env): EvalGuardRunner {
  return async request => {
    const directory = mkdtempSync(join(tmpdir(), 'launchpad-scope-'));
    const path = join(directory, 'request.json');
    try {
      writeFileSync(path, JSON.stringify(request), { encoding: 'utf-8', mode: 0o600 });
      const python = env.BOT_EVAL_PYTHON || 'python3';
      const home = env.BOT_EVAL_RSI_HOME || RSI_HOME;
      const combined = [home, env.PYTHONPATH].filter(Boolean).join(':');
      const result = await runGuard(python, ['-m', 'launchpad_rsi', 'scope', '--request', path], { ...env, PYTHONPATH: combined });
      if (result.code !== 0) {
        throw new Error(`scope sidecar exited ${result.code}: ${result.stderr.trim().slice(0, 500)}`);
      }
      return JSON.parse(result.stdout) as ScopeVerdict;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

function runGuard(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const limit = 1_000_000;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('scope sidecar timed out'));
    }, DEFAULT_GUARD_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on('data', chunk => { if (stdout.length < limit) stdout += String(chunk); });
    child.stderr.on('data', chunk => { if (stderr.length < limit) stderr += String(chunk); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

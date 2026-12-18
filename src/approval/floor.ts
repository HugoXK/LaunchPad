import { PLATFORM_RISK_TYPES } from './policy.js';

/**
 * Platform deterministic safety floor (#46). It is hard-coded in the control plane and always evaluated before (and
 * independently from) any AI semantic classification: matched paths force a human maintainer approval and forbid
 * automatic enqueueing. A classifier error fails closed the same way.
 */
export interface PlatformFloorHit {
  risk_type_id: string;
  reason: string;
  files: string[];
  codes: string[];
}

export const POLICY_PROTECTED_PATHS = {
  workflow_prefixes: ['.github/workflows'],
  trusted_instruction_files: ['AGENTS.md', 'CLAUDE.md'],
  trusted_instruction_prefixes: ['.agents/skills', '.pi/skills'],
  policy_config_prefixes: ['.launchpad/approval-policy', '.launchpad/approval/'],
} as const;

/** Normalizes a diff path to a clean POSIX repository path, resolving `.`/`..` and Windows separators defensively. */
export function normalizeRepoPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let path = raw.trim().replace(/\\/g, '/');
  if (!path) return null;
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { parts.pop(); continue; }
    parts.push(part);
  }
  return parts.length ? parts.join('/') : null;
}

const hasPrefix = (path: string, prefix: string) => path === prefix || path.startsWith(prefix + '/');

function pathFloor(path: string): { risk_type_id: string; code: string } | null {
  if (hasPrefix(path, POLICY_PROTECTED_PATHS.workflow_prefixes[0])) return { risk_type_id: 'platform:workflow_change', code: 'workflow_file' };
  if ((POLICY_PROTECTED_PATHS.trusted_instruction_files as readonly string[]).includes(path)
    || POLICY_PROTECTED_PATHS.trusted_instruction_prefixes.some(prefix => hasPrefix(path, prefix))) {
    return { risk_type_id: 'platform:trusted_instructions', code: 'trusted_instruction_file' };
  }
  if (POLICY_PROTECTED_PATHS.policy_config_prefixes.some(prefix => path.startsWith(prefix))) {
    return { risk_type_id: 'platform:policy_config', code: 'policy_config_file' };
  }
  return null;
}

/** Deterministic protected-path and flag checks. Never consults the AI classifier or project policy. */
export function detectPlatformFloor(input: { files?: unknown; policy_changed?: boolean }): PlatformFloorHit[] {
  const hits = new Map<string, { files: Set<string>; codes: Set<string> }>();
  const record = (riskTypeId: string, file: string | null, code: string) => {
    let hit = hits.get(riskTypeId);
    if (!hit) hits.set(riskTypeId, hit = { files: new Set(), codes: new Set() });
    hit.codes.add(code);
    if (file) hit.files.add(file);
  };
  if (Array.isArray(input.files)) {
    for (const raw of input.files) {
      const path = normalizeRepoPath(raw);
      if (!path) continue;
      const match = pathFloor(path);
      if (match) record(match.risk_type_id, path, match.code);
    }
  }
  if (input.policy_changed === true) record('platform:policy_config', null, 'policy_changed');
  return [...hits.entries()].map(([riskTypeId, hit]) => ({
    risk_type_id: riskTypeId,
    reason: `${PLATFORM_RISK_TYPES[riskTypeId]?.name ?? riskTypeId}: ${[...hit.codes].join(', ')}`,
    files: [...hit.files].sort(),
    codes: [...hit.codes].sort(),
  }));
}

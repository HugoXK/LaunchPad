import { normalizeRuleId, ruleCategory } from '../rule-catalog.js';

/** Placeholder defaults approved by the Owner decision 2026-12-19 06:34Z for #48 S3; adjustable per repository where noted. */
export const REVIEW_PRUNING_DEFAULTS = {
  windowDays: 90,
  minExposures: 20,
  adoptionFloor: 0.10,
  dismissalThreshold: 0.50,
  clusterWindowDays: 180,
  clusterMinOccurrences: 2,
  rawRetentionDays: 180,
  hotspotWindowDays: 30,
  hotspotTopN: 5,
  hotspotMinHits: 3,
  hotspotConcurrencyThreshold: 3,
} as const;

export interface HotspotSettings {
  hotspot_window_days: number;
  hotspot_top_n: number;
  hotspot_min_hits: number;
  hotspot_concurrency_threshold: number;
}

export const HOTSPOT_SETTING_LIMITS = {
  hotspot_window_days: { min: 1, max: 180 },
  hotspot_top_n: { min: 1, max: 20 },
  hotspot_min_hits: { min: 1, max: 100 },
  hotspot_concurrency_threshold: { min: 1, max: 20 },
} as const;

export const DEFAULT_HOTSPOT_SETTINGS: HotspotSettings = {
  hotspot_window_days: REVIEW_PRUNING_DEFAULTS.hotspotWindowDays,
  hotspot_top_n: REVIEW_PRUNING_DEFAULTS.hotspotTopN,
  hotspot_min_hits: REVIEW_PRUNING_DEFAULTS.hotspotMinHits,
  hotspot_concurrency_threshold: REVIEW_PRUNING_DEFAULTS.hotspotConcurrencyThreshold,
};

export interface RuleStats {
  rule_id: string;
  category: string;
  exposures: number;
  adopted: number;
  dismissed: number;
}

export interface RuleEvaluation extends RuleStats {
  adoption_rate: number | null;
  dismissal_rate: number | null;
  status: 'insufficient_data' | 'ok';
  suggestion: null | 'zero_adoption' | 'high_noise';
  reasons: string[];
}

export function evaluateRulePruning(stats: RuleStats): RuleEvaluation {
  const exposures = Math.max(0, stats.exposures);
  const adopted = Math.max(0, Math.min(exposures, stats.adopted));
  const dismissed = Math.max(0, Math.min(exposures, stats.dismissed));
  const adoptionRate = exposures > 0 ? adopted / exposures : null;
  const dismissalRate = exposures > 0 ? dismissed / exposures : null;
  const base = { ...stats, exposures, adopted, dismissed, adoption_rate: adoptionRate, dismissal_rate: dismissalRate };
  if (exposures < REVIEW_PRUNING_DEFAULTS.minExposures) {
    return { ...base, status: 'insufficient_data', suggestion: null, reasons: [`exposures_below_${REVIEW_PRUNING_DEFAULTS.minExposures}`] };
  }
  if (adopted === 0) {
    return { ...base, status: 'ok', suggestion: 'zero_adoption', reasons: ['zero_adoption'] };
  }
  if (adoptionRate !== null && dismissalRate !== null
    && adoptionRate < REVIEW_PRUNING_DEFAULTS.adoptionFloor
    && dismissalRate > REVIEW_PRUNING_DEFAULTS.dismissalThreshold) {
    return { ...base, status: 'ok', suggestion: 'high_noise', reasons: ['adoption_below_10_percent', 'dismissal_above_50_percent'] };
  }
  return { ...base, status: 'ok', suggestion: null, reasons: [] };
}

export function normalizeClusterPath(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '(none)';
  const normalized = raw
    .replace(/\\/g, '/')
    .replace(/[?#].*$/, '')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '')
    .toLowerCase();
  return normalized || '(none)';
}

export function directoryOfPath(value: unknown): string {
  const path = normalizeClusterPath(value);
  if (path === '(none)') return '(none)';
  const slash = path.lastIndexOf('/');
  return slash > 0 ? path.slice(0, slash) : '(root)';
}

export function defectSignature(ruleId: string, normalizedPath: string): string {
  return `${ruleCategory(ruleId)}|${ruleId}|${normalizedPath}`;
}

export interface HotspotEventInput {
  pr_number: number;
  path: string;
  ever_conflicted: boolean;
  is_high_risk: boolean;
}

export interface HotspotDirectory {
  directory: string;
  hits: number;
  pr_numbers: number[];
  conflict_hits: number;
  high_risk_hits: number;
  open_pr_numbers: number[];
  concurrent_open_prs: number;
  alert: boolean;
}

/** 30d directory risks: one hit per PR touching the directory with a conflict or high-risk flag, top-N above min hits. */
export function computeHotspotDirectories(
  events: HotspotEventInput[],
  openFiles: Array<{ pr_number: number; path: string }>,
  settings: HotspotSettings,
): HotspotDirectory[] {
  const byDirectory = new Map<string, { prs: Set<number>; conflicts: Set<number>; highRisk: Set<number> }>();
  for (const event of events) {
    if (!event.ever_conflicted && !event.is_high_risk) continue;
    const directory = directoryOfPath(event.path);
    let entry = byDirectory.get(directory);
    if (!entry) { entry = { prs: new Set(), conflicts: new Set(), highRisk: new Set() }; byDirectory.set(directory, entry); }
    entry.prs.add(event.pr_number);
    if (event.ever_conflicted) entry.conflicts.add(event.pr_number);
    if (event.is_high_risk) entry.highRisk.add(event.pr_number);
  }
  const openByDirectory = new Map<string, Set<number>>();
  for (const file of openFiles) {
    const directory = directoryOfPath(file.path);
    if (!byDirectory.has(directory)) continue;
    let set = openByDirectory.get(directory);
    if (!set) { set = new Set(); openByDirectory.set(directory, set); }
    set.add(file.pr_number);
  }
  return [...byDirectory.entries()]
    .map(([directory, entry]) => {
      const open = [...(openByDirectory.get(directory) ?? new Set<number>())].sort((a, b) => a - b);
      const prs = [...entry.prs].sort((a, b) => a - b);
      const concurrent = open.length;
      return {
        directory,
        hits: prs.length,
        pr_numbers: prs,
        conflict_hits: entry.conflicts.size,
        high_risk_hits: entry.highRisk.size,
        open_pr_numbers: open,
        concurrent_open_prs: concurrent,
        alert: concurrent >= settings.hotspot_concurrency_threshold,
      };
    })
    .filter(item => item.hits >= settings.hotspot_min_hits)
    .sort((a, b) => b.hits - a.hits || a.directory.localeCompare(b.directory))
    .slice(0, settings.hotspot_top_n);
}

/** Parses a JSON string or PG jsonb value into a plain array/object; returns null for invalid input. */
export function parseJsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

export function normalizeRuleIdOrNull(value: unknown): string | null {
  return normalizeRuleId(value);
}

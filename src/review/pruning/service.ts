import { createHash } from 'node:crypto';
import { fail } from '../../core/security.js';
import type { Row, Store } from '../../storage/database.js';
import { builtinReviewRuleIds, normalizeRuleId, ruleCategory } from '../rule-catalog.js';
import {
  DEFAULT_HOTSPOT_SETTINGS,
  HOTSPOT_SETTING_LIMITS,
  REVIEW_PRUNING_DEFAULTS,
  computeHotspotDirectories,
  defectSignature,
  directoryOfPath,
  evaluateRulePruning,
  normalizeClusterPath,
  parseJsonValue,
  type HotspotDirectory,
  type HotspotEventInput,
  type HotspotSettings,
  type RuleEvaluation,
} from './policy.js';
import {
  emitScheduleEvent,
  listClusters,
  listRollups,
  readPruningSettings,
  writePruningSettings,
  mapCluster,
  type ClusterView,
  type RollupView,
} from './storage.js';

const DAY_MS = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

export interface PruningOverview {
  repository_id: string;
  generated_at: string;
  defaults: typeof REVIEW_PRUNING_DEFAULTS;
  settings: HotspotSettings;
  window_days: number;
  min_exposures: number;
  rules: RuleEvaluation[];
  suggestions: RuleEvaluation[];
  legacy_untagged_findings: number;
  clusters: ClusterView[];
  hotspots: HotspotDirectory[];
  rollups: RollupView[];
}

export interface InspectionResult extends PruningOverview {
  archived: { findings: number; rollups_updated: number; cutoff: string };
  alerts_emitted: number;
}

function statsMap(rows: Row[]): Map<string, { exposures: number; adopted: number; dismissed: number }> {
  const map = new Map<string, { exposures: number; adopted: number; dismissed: number }>();
  for (const row of rows) {
    const ruleId = normalizeRuleId(row.rule_id);
    if (!ruleId) continue;
    const current = map.get(ruleId) ?? { exposures: 0, adopted: 0, dismissed: 0 };
    current.exposures += Number(row.exposures ?? 0);
    current.adopted += Number(row.adopted ?? 0);
    current.dismissed += Number(row.dismissed ?? 0);
    map.set(ruleId, current);
  }
  return map;
}

async function loadRuleEvaluations(store: Store, repositoryId: string, nowMs: number): Promise<{
  rules: RuleEvaluation[];
  suggestions: RuleEvaluation[];
  legacyUntagged: number;
}> {
  const since = iso(nowMs - REVIEW_PRUNING_DEFAULTS.windowDays * DAY_MS);
  const rows = await store.pg.sql`
    SELECT rule_id,
      count(*)::int AS exposures,
      count(*) FILTER (WHERE resolved_at IS NOT NULL)::int AS adopted,
      count(*) FILTER (WHERE resolved_at IS NULL AND dismissed_at IS NOT NULL)::int AS dismissed
    FROM pr_ai_review_findings
    WHERE repository_id=${repositoryId} AND created_at >= ${since} AND rule_id IS NOT NULL
    GROUP BY rule_id`;
  const [legacyRow] = await store.pg.sql`
    SELECT count(*)::int AS n FROM pr_ai_review_findings
    WHERE repository_id=${repositoryId} AND created_at >= ${since} AND rule_id IS NULL`;
  const observed = statsMap(rows);
  const ids = [...builtinReviewRuleIds, ...[...observed.keys()].filter(id => !builtinReviewRuleIds.includes(id)).sort()];
  const rules = ids.map(ruleId => {
    const stats = observed.get(ruleId) ?? { exposures: 0, adopted: 0, dismissed: 0 };
    return evaluateRulePruning({ rule_id: ruleId, category: ruleCategory(ruleId), ...stats });
  });
  return {
    rules,
    suggestions: rules.filter(rule => rule.suggestion !== null),
    legacyUntagged: Number(legacyRow?.n ?? 0),
  };
}

async function loadHotspots(store: Store, repositoryId: string, settings: HotspotSettings, nowMs: number): Promise<HotspotDirectory[]> {
  const since = iso(nowMs - settings.hotspot_window_days * DAY_MS);
  const rows = await store.pg.sql`
    SELECT f.pr_number, f.path, m.ever_conflicted, m.is_high_risk
    FROM pr_lifecycle_files f
    JOIN pr_lifecycle_metrics m
      ON m.repository_id=f.repository_id AND m.pr_number=f.pr_number
    WHERE f.repository_id=${repositoryId}
      AND (m.ever_conflicted=1 OR m.is_high_risk=1)
      AND COALESCE(m.merged_at, m.updated_at, m.created_at) >= ${since}`;
  const openRows = await store.pg.sql`
    SELECT f.pr_number, f.path
    FROM pr_lifecycle_files f
    JOIN pr_lifecycle_metrics m
      ON m.repository_id=f.repository_id AND m.pr_number=f.pr_number
    WHERE f.repository_id=${repositoryId} AND m.state='open'`;
  const events: HotspotEventInput[] = rows.map(row => ({
    pr_number: Number(row.pr_number),
    path: String(row.path ?? ''),
    ever_conflicted: Number(row.ever_conflicted) === 1,
    is_high_risk: Number(row.is_high_risk) === 1,
  }));
  const openFiles = openRows.map(row => ({ pr_number: Number(row.pr_number), path: String(row.path ?? '') }));
  return computeHotspotDirectories(events, openFiles, settings);
}

interface ClusterAggregate {
  signature: string;
  category: string;
  rule_id: string;
  normalized_path: string;
  occurrences: number;
  first_seen_at: string;
  last_seen_at: string;
  samples: string[];
}

async function loadClusterAggregates(store: Store, repositoryId: string, nowMs: number): Promise<ClusterAggregate[]> {
  const since = iso(nowMs - REVIEW_PRUNING_DEFAULTS.clusterWindowDays * DAY_MS);
  const rows = await store.pg.sql`
    SELECT rule_id, path, count(*)::int AS occurrences,
      min(created_at) AS first_seen_at, max(created_at) AS last_seen_at,
      (array_agg(id ORDER BY created_at DESC))[1:5] AS samples
    FROM pr_ai_review_findings
    WHERE repository_id=${repositoryId} AND created_at >= ${since} AND rule_id IS NOT NULL
    GROUP BY rule_id, path`;
  const merged = new Map<string, ClusterAggregate>();
  for (const row of rows) {
    const ruleId = normalizeRuleId(row.rule_id);
    if (!ruleId) continue;
    const normalizedPath = normalizeClusterPath(row.path);
    const signature = defectSignature(ruleId, normalizedPath);
    const samplesRaw = parseJsonValue(row.samples);
    const samples = Array.isArray(samplesRaw) ? samplesRaw.map(String) : [];
    const first = new Date(String(row.first_seen_at)).toISOString();
    const last = new Date(String(row.last_seen_at)).toISOString();
    const existing = merged.get(signature);
    if (!existing) {
      merged.set(signature, {
        signature,
        category: ruleCategory(ruleId),
        rule_id: ruleId,
        normalized_path: normalizedPath,
        occurrences: Number(row.occurrences ?? 0),
        first_seen_at: first,
        last_seen_at: last,
        samples: samples.slice(0, 5),
      });
      continue;
    }
    existing.occurrences += Number(row.occurrences ?? 0);
    if (first < existing.first_seen_at) existing.first_seen_at = first;
    if (last > existing.last_seen_at) existing.last_seen_at = last;
    existing.samples = [...new Set([...existing.samples, ...samples])].slice(0, 5);
  }
  return [...merged.values()];
}

async function persistClusters(store: Store, repositoryId: string, aggregates: ClusterAggregate[], nowIso: string): Promise<void> {
  await store.pg.transaction(async () => {
    const existingRows = await store.pg.sql`
      SELECT id, signature FROM review_defect_clusters WHERE repository_id=${repositoryId}`;
    const existing = new Map(existingRows.map(row => [String(row.signature), String(row.id)]));
    const present = new Set<string>();
    for (const aggregate of aggregates) {
      const existingId = existing.get(aggregate.signature);
      if (aggregate.occurrences < REVIEW_PRUNING_DEFAULTS.clusterMinOccurrences && !existingId) continue;
      present.add(aggregate.signature);
      const id = existingId ?? `rdc_${createHash('sha256').update(`${repositoryId}|${aggregate.signature}`).digest('hex').slice(0, 24)}`;
      await store.pg.sql`
        INSERT INTO review_defect_clusters(
          id, repository_id, signature, category, rule_id, normalized_path, occurrences,
          first_seen_at, last_seen_at, sample_finding_ids, status, created_at, updated_at
        ) VALUES(
          ${id}, ${repositoryId}, ${aggregate.signature}, ${aggregate.category}, ${aggregate.rule_id},
          ${aggregate.normalized_path}, ${aggregate.occurrences}, ${aggregate.first_seen_at},
          ${aggregate.last_seen_at}, ${JSON.stringify(aggregate.samples)}, 'pending', ${nowIso}, ${nowIso}
        )
        ON CONFLICT (repository_id, signature) DO UPDATE SET
          category=EXCLUDED.category,
          rule_id=EXCLUDED.rule_id,
          normalized_path=EXCLUDED.normalized_path,
          occurrences=EXCLUDED.occurrences,
          first_seen_at=EXCLUDED.first_seen_at,
          last_seen_at=EXCLUDED.last_seen_at,
          sample_finding_ids=EXCLUDED.sample_finding_ids,
          updated_at=EXCLUDED.updated_at`;
    }
    for (const signature of existing.keys()) {
      if (present.has(signature)) continue;
      await store.pg.sql`
        UPDATE review_defect_clusters SET occurrences=0, updated_at=${nowIso}
        WHERE repository_id=${repositoryId} AND signature=${signature}`;
    }
  });
}

async function archiveOldFindings(store: Store, repositoryId: string, nowMs: number): Promise<{
  findings: number;
  rollups_updated: number;
  cutoff: string;
}> {
  const cutoff = iso(nowMs - REVIEW_PRUNING_DEFAULTS.rawRetentionDays * DAY_MS);
  return await store.pg.transaction(async () => {
    const rollups = await store.pg.sql`
      SELECT rule_id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM') AS bucket_month,
        count(*)::int AS exposures,
        count(*) FILTER (WHERE resolved_at IS NOT NULL)::int AS adopted,
        count(*) FILTER (WHERE resolved_at IS NULL AND dismissed_at IS NOT NULL)::int AS dismissed
      FROM pr_ai_review_findings
      WHERE repository_id=${repositoryId} AND created_at < ${cutoff} AND rule_id IS NOT NULL
      GROUP BY rule_id, bucket_month`;
    const nowIso = iso(nowMs);
    let updated = 0;
    for (const row of rollups) {
      const ruleId = normalizeRuleId(row.rule_id);
      if (!ruleId) continue;
      await store.pg.sql`
        INSERT INTO review_rule_rollups(repository_id, rule_id, bucket_month, exposures, adopted, dismissed, updated_at)
        VALUES(${repositoryId}, ${ruleId}, ${String(row.bucket_month)}, ${Number(row.exposures ?? 0)},
          ${Number(row.adopted ?? 0)}, ${Number(row.dismissed ?? 0)}, ${nowIso})
        ON CONFLICT (repository_id, rule_id, bucket_month) DO UPDATE SET
          exposures=review_rule_rollups.exposures + EXCLUDED.exposures,
          adopted=review_rule_rollups.adopted + EXCLUDED.adopted,
          dismissed=review_rule_rollups.dismissed + EXCLUDED.dismissed,
          updated_at=EXCLUDED.updated_at`;
      updated++;
    }
    const [countRow] = await store.pg.sql`
      SELECT count(*)::int AS n FROM pr_ai_review_findings
      WHERE repository_id=${repositoryId} AND created_at < ${cutoff}`;
    const findings = Number(countRow?.n ?? 0);
    await store.pg.sql`
      DELETE FROM pr_ai_review_findings WHERE repository_id=${repositoryId} AND created_at < ${cutoff}`;
    return { findings, rollups_updated: updated, cutoff };
  });
}

function visibleClusters(clusters: ClusterView[]): ClusterView[] {
  return clusters.filter(cluster => cluster.status !== 'pending' || cluster.occurrences >= REVIEW_PRUNING_DEFAULTS.clusterMinOccurrences);
}

export async function readPruningOverview(store: Store, repositoryId: string, options: { now?: Date } = {}): Promise<PruningOverview> {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const [settings, ruleData, clusters, rollups] = await Promise.all([
    readPruningSettings(store, repositoryId),
    loadRuleEvaluations(store, repositoryId, nowMs),
    listClusters(store, repositoryId),
    listRollups(store, repositoryId),
  ]);
  const hotspots = await loadHotspots(store, repositoryId, settings, nowMs);
  return {
    repository_id: repositoryId,
    generated_at: iso(nowMs),
    defaults: REVIEW_PRUNING_DEFAULTS,
    settings,
    window_days: REVIEW_PRUNING_DEFAULTS.windowDays,
    min_exposures: REVIEW_PRUNING_DEFAULTS.minExposures,
    rules: ruleData.rules,
    suggestions: ruleData.suggestions,
    legacy_untagged_findings: ruleData.legacyUntagged,
    clusters: visibleClusters(clusters),
    hotspots,
    rollups,
  };
}

export interface InspectionOptions {
  now?: Date;
  actorId?: string;
}

/**
 * Daily inspection for #48 S3: archives raw findings past 180d into rollups, computes 90d per-rule pruning suggestions,
 * persists 180d defect clusters and 30d hotspot concurrency warnings, emits audited notification events, and never
 * edits prompts, skills, code, permissions or model state.
 */
export async function runReviewPruningInspection(store: Store, repositoryId: string, options: InspectionOptions = {}): Promise<InspectionResult> {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = iso(nowMs);
  const archived = await archiveOldFindings(store, repositoryId, nowMs);
  const aggregates = await loadClusterAggregates(store, repositoryId, nowMs);
  await persistClusters(store, repositoryId, aggregates, nowIso);
  const overview = await readPruningOverview(store, repositoryId, { now });
  const dateBucket = nowIso.slice(0, 10);
  let alertsEmitted = 0;

  await store.pg.transaction(async () => {
    for (const suggestion of overview.suggestions) {
      const key = `review.pruning:${repositoryId}:${suggestion.rule_id}:${suggestion.suggestion}:${dateBucket}`;
      const inserted = await emitScheduleEvent(store, {
        eventKey: key,
        projectId: repositoryId,
        type: 'review.pruning.suggested',
        incident: key,
        payload: {
          repository_id: repositoryId,
          rule_id: suggestion.rule_id,
          category: suggestion.category,
          suggestion: suggestion.suggestion,
          reasons: suggestion.reasons,
          exposures: suggestion.exposures,
          adopted: suggestion.adopted,
          dismissed: suggestion.dismissed,
          adoption_rate: suggestion.adoption_rate,
          dismissal_rate: suggestion.dismissal_rate,
          window_days: REVIEW_PRUNING_DEFAULTS.windowDays,
          min_exposures: REVIEW_PRUNING_DEFAULTS.minExposures,
        },
        createdAt: nowMs,
      });
      if (inserted) alertsEmitted++;
    }
    for (const hotspot of overview.hotspots) {
      if (!hotspot.alert) continue;
      const key = `review.hotspot:${repositoryId}:${hotspot.directory}:${dateBucket}`;
      const inserted = await emitScheduleEvent(store, {
        eventKey: key,
        projectId: repositoryId,
        type: 'review.hotspot.concurrency',
        incident: key,
        payload: {
          repository_id: repositoryId,
          directory: hotspot.directory,
          hits: hotspot.hits,
          concurrent_open_prs: hotspot.concurrent_open_prs,
          threshold: overview.settings.hotspot_concurrency_threshold,
          open_pr_numbers: hotspot.open_pr_numbers,
          window_days: overview.settings.hotspot_window_days,
        },
        createdAt: nowMs,
      });
      if (inserted) alertsEmitted++;
    }
  });

  store.audit(options.actorId ?? 'system', 'review.pruning.inspected',
    `${repositoryId}:${overview.suggestions.length}suggestions:${overview.hotspots.filter(h => h.alert).length}hotspots:${archived.findings}archived`, repositoryId);

  return { ...overview, archived, alerts_emitted: alertsEmitted };
}

export async function updatePruningSettings(
  store: Store,
  repositoryId: string,
  input: Record<string, unknown>,
  actorId: string,
  options: { now?: Date } = {},
): Promise<HotspotSettings> {
  const current = await readPruningSettings(store, repositoryId);
  const next: HotspotSettings = { ...current };
  const keys = Object.keys(DEFAULT_HOTSPOT_SETTINGS) as Array<keyof HotspotSettings>;
  if (!keys.some(key => input[key] !== undefined)) fail(400, 'review_pruning_invalid_input', 'settings');
  for (const key of keys) {
    if (input[key] === undefined) continue;
    const value = input[key];
    const limits = HOTSPOT_SETTING_LIMITS[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < limits.min || value > limits.max) {
      return fail(400, 'review_pruning_invalid_input', key);
    }
    next[key] = value as number;
  }
  const nowIso = iso((options.now ?? new Date()).getTime());
  const saved = await writePruningSettings(store, repositoryId, next, nowIso);
  store.audit(actorId, 'review.pruning.settings_updated',
    `${repositoryId}:window=${saved.hotspot_window_days}:top=${saved.hotspot_top_n}:min_hits=${saved.hotspot_min_hits}:concurrency=${saved.hotspot_concurrency_threshold}`,
    repositoryId);
  return saved;
}

export async function resolveDefectCluster(
  store: Store,
  repositoryId: string,
  clusterId: string,
  action: 'confirm' | 'dismiss',
  actorId: string,
  rawReason: unknown,
  options: { now?: Date } = {},
): Promise<ClusterView> {
  const reason = typeof rawReason === 'string' ? rawReason.trim() : '';
  if (!reason || reason.length > 500) fail(400, 'review_pruning_invalid_input', 'reason');
  const nowIso = iso((options.now ?? new Date()).getTime());
  const result = await store.pg.transaction(async () => {
    const [row] = await store.pg.sql`
      SELECT * FROM review_defect_clusters WHERE repository_id=${repositoryId} AND id=${clusterId} FOR UPDATE`;
    if (!row) return fail(404, 'review_pruning_cluster_not_found');
    if (String(row.status) !== 'pending') return fail(409, 'review_pruning_cluster_already_resolved');
    const status = action === 'confirm' ? 'confirmed' : 'dismissed';
    const [updated] = await store.pg.sql`
      UPDATE review_defect_clusters
      SET status=${status}, resolved_by=${actorId}, resolved_at=${nowIso}, reason=${reason}, updated_at=${nowIso}
      WHERE repository_id=${repositoryId} AND id=${clusterId}
      RETURNING *`;
    if (!updated) return fail(500, 'review_pruning_cluster_update_failed');
    return mapCluster(updated);
  });
  store.audit(actorId, action === 'confirm' ? 'review.pruning.cluster_confirmed' : 'review.pruning.cluster_dismissed',
    `${result.id}:${reason.slice(0, 120)}`, repositoryId);
  return result;
}

/** Pure helper exported for tests and callers that want the directory of a raw finding path. */
export function hotspotDirectoryOf(path: unknown): string {
  return directoryOfPath(path);
}

-- #48 S3: review rule telemetry, pruning suggestions, defect clusters and hotspot concurrency warnings.
-- Additive only: two nullable finding columns, one index, and three new tables. Existing data and approval tables stay
-- untouched. Findings without rule_id are legacy telemetry and are excluded from per-rule pruning statistics.

ALTER TABLE pr_ai_review_findings ADD COLUMN rule_id TEXT;
ALTER TABLE pr_ai_review_findings ADD COLUMN path TEXT;
CREATE INDEX pr_ai_findings_rule ON pr_ai_review_findings(repository_id, rule_id, created_at);

-- Aggregates archived just before raw findings older than the 180d retention window are deleted.
CREATE TABLE review_rule_rollups (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  rule_id TEXT NOT NULL,
  bucket_month TEXT NOT NULL,
  exposures INTEGER NOT NULL DEFAULT 0,
  adopted INTEGER NOT NULL DEFAULT 0,
  dismissed INTEGER NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, rule_id, bucket_month)
);

-- 180d normalized defect signatures (category + rule/check key + normalized path). Two or more occurrences show up as
-- a pending suggestion; only a maintainer confirm/dismiss resolves it, and confirmation only records the decision.
CREATE TABLE review_defect_clusters (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  signature TEXT NOT NULL,
  category TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  normalized_path TEXT NOT NULL,
  occurrences INTEGER NOT NULL DEFAULT 0,
  first_seen_at timestamptz,
  last_seen_at timestamptz,
  sample_finding_ids jsonb NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'dismissed')),
  resolved_by TEXT,
  resolved_at timestamptz,
  reason TEXT NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (repository_id, signature)
);
CREATE INDEX review_defect_clusters_repo ON review_defect_clusters(repository_id, status, occurrences DESC);

-- Per-repository hotspot thresholds; conservative placeholders approved 2026-12-19 (adjustable).
CREATE TABLE review_pruning_settings (
  repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
  hotspot_window_days INTEGER NOT NULL DEFAULT 30 CHECK (hotspot_window_days BETWEEN 1 AND 180),
  hotspot_top_n INTEGER NOT NULL DEFAULT 5 CHECK (hotspot_top_n BETWEEN 1 AND 20),
  hotspot_min_hits INTEGER NOT NULL DEFAULT 3 CHECK (hotspot_min_hits BETWEEN 1 AND 100),
  hotspot_concurrency_threshold INTEGER NOT NULL DEFAULT 3 CHECK (hotspot_concurrency_threshold BETWEEN 1 AND 20),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

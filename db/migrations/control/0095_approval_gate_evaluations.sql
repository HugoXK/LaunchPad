-- #46: advisory approval gate (evaluate and display only; it never blocks a merge and never enqueues).
-- One row per pull request head; re-evaluating the same head updates that row and records the latest trigger and time.
-- Structured results only: no tokens, pull request bodies or free model text are stored. Nothing reads this table yet.

CREATE TABLE approval_gate_evaluations (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  head_sha TEXT NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  policy_revision INTEGER NOT NULL CHECK (policy_revision >= 0),
  policy_definitions_version TEXT NOT NULL DEFAULT '',
  mode TEXT CHECK (mode IS NULL OR mode IN ('shadow', 'enforced')),
  trigger_source TEXT NOT NULL CHECK (trigger_source IN ('pr_opened', 'pr_synchronize', 'review_changed', 'checks_completed')),
  outcome TEXT NOT NULL CHECK (outcome IN ('satisfied', 'pending', 'evaluation_failed')),
  conclusion TEXT NOT NULL CHECK (conclusion IN ('success', 'neutral')),
  required_approvals smallint NOT NULL DEFAULT 0,
  qualifying_approvals smallint NOT NULL DEFAULT 0,
  missing_approvals smallint NOT NULL DEFAULT 0,
  would_auto_enqueue smallint NOT NULL DEFAULT 0 CHECK (would_auto_enqueue IN (0, 1)),
  platform_floor_triggered smallint NOT NULL DEFAULT 0 CHECK (platform_floor_triggered IN (0, 1)),
  platform_floor_hits jsonb NOT NULL DEFAULT '[]',
  matched_risk_types jsonb NOT NULL DEFAULT '[]',
  signals jsonb NOT NULL DEFAULT '{}',
  missing_signals jsonb NOT NULL DEFAULT '[]',
  classifier_error_category TEXT,
  error_category TEXT,
  check_run_id bigint,
  evaluation_count INTEGER NOT NULL DEFAULT 1 CHECK (evaluation_count > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  evaluated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, head_sha)
);

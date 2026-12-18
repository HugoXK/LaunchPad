-- Delivery observability facts for #42: conflict history, touched files, AI review findings,
-- issue lifecycle, PR gate CI runs and daily open-PR snapshots. Existing #13 tables stay compatible.

ALTER TABLE pr_lifecycle_metrics
  ADD COLUMN ever_conflicted smallint NOT NULL DEFAULT 0 CHECK (ever_conflicted IN (0,1)),
  ADD COLUMN conflict_count INTEGER NOT NULL DEFAULT 0 CHECK (conflict_count >= 0),
  ADD COLUMN first_effective_feedback_at timestamptz,
  ADD COLUMN last_conflict_at timestamptz;

CREATE INDEX pr_metrics_repo_effective_feedback
  ON pr_lifecycle_metrics(repository_id, first_effective_feedback_at)
  WHERE first_effective_feedback_at IS NOT NULL;
CREATE INDEX pr_metrics_repo_conflicted
  ON pr_lifecycle_metrics(repository_id, target_is_default_branch, merged_at)
  WHERE state = 'merged' AND ever_conflicted = 1;

-- Paths touched by each PR (the same list used for high-risk classification and conflict hotspots).
CREATE TABLE pr_lifecycle_files (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL,
  path TEXT NOT NULL,
  PRIMARY KEY (repository_id, pr_number, path)
);
CREATE INDEX pr_lifecycle_files_path ON pr_lifecycle_files(repository_id, path);

CREATE TABLE issue_lifecycle_metrics (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  issue_number INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK(state IN ('open','closed')),
  is_bot_issue smallint NOT NULL DEFAULT 0 CHECK (is_bot_issue IN (0,1)),
  author_github_id TEXT,
  author_login TEXT,
  created_at timestamptz NOT NULL,
  first_effective_response_at timestamptz,
  first_response_kind TEXT,
  closed_at timestamptz,
  reopened_count INTEGER NOT NULL DEFAULT 0,
  waiting_human_since timestamptz,
  waiting_human_ms bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (repository_id, issue_number)
);
CREATE INDEX issue_metrics_repo_created ON issue_lifecycle_metrics(repository_id, created_at);
CREATE INDEX issue_metrics_repo_closed ON issue_lifecycle_metrics(repository_id, closed_at);
CREATE INDEX issue_metrics_repo_open ON issue_lifecycle_metrics(repository_id, state, created_at);

CREATE TABLE issue_lifecycle_events (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  issue_number INTEGER NOT NULL,
  event_type TEXT NOT NULL CHECK(event_type IN ('opened','comment','closed','reopened','waiting_human','left_waiting_human')),
  actor_github_id TEXT,
  actor_is_bot smallint NOT NULL DEFAULT 0 CHECK (actor_is_bot IN (0,1)),
  external_ref TEXT NOT NULL,
  meta jsonb NOT NULL DEFAULT '{}',
  occurred_at timestamptz NOT NULL,
  UNIQUE(repository_id, issue_number, event_type, external_ref)
);
CREATE INDEX issue_events_repo_issue_time ON issue_lifecycle_events(repository_id, issue_number, occurred_at, seq);

CREATE TABLE pr_ai_review_findings (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  head_sha TEXT,
  comment_id bigint,
  finding_ref TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT 'discussion',
  actionable smallint NOT NULL DEFAULT 0 CHECK (actionable IN (0,1)),
  severity TEXT,
  title TEXT NOT NULL DEFAULT '',
  body_excerpt TEXT NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL,
  resolved_at timestamptz,
  resolved_head_sha TEXT,
  dismissed_at timestamptz,
  UNIQUE(repository_id, pr_number, finding_ref)
);
CREATE INDEX pr_ai_findings_pr ON pr_ai_review_findings(repository_id, pr_number, created_at);
CREATE INDEX pr_ai_findings_comment ON pr_ai_review_findings(repository_id, pr_number, comment_id) WHERE comment_id IS NOT NULL;

CREATE TABLE pr_gate_ci_runs (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  run_id bigint NOT NULL,
  head_sha TEXT,
  head_branch TEXT NOT NULL DEFAULT '',
  pr_number INTEGER,
  workflow_key TEXT NOT NULL DEFAULT '',
  workflow_name TEXT NOT NULL DEFAULT '',
  event TEXT NOT NULL DEFAULT '',
  run_attempt INTEGER NOT NULL DEFAULT 1,
  conclusion TEXT NOT NULL DEFAULT '',
  started_at timestamptz,
  concluded_at timestamptz NOT NULL,
  duration_ms bigint,
  PRIMARY KEY (repository_id, run_id)
);
CREATE INDEX pr_gate_ci_repo_pr ON pr_gate_ci_runs(repository_id, pr_number, head_sha, run_attempt);
CREATE INDEX pr_gate_ci_repo_concluded ON pr_gate_ci_runs(repository_id, concluded_at);

CREATE TABLE repository_delivery_daily_snapshots (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  snapshot_date date NOT NULL,
  open_non_draft INTEGER NOT NULL DEFAULT 0,
  conflicted INTEGER NOT NULL DEFAULT 0,
  draft_count INTEGER NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (repository_id, snapshot_date)
);

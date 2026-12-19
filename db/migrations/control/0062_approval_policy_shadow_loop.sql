-- #48 S2: quality outer loop with shadow-first approval tightening.
-- Separate from the base approval policy revisions (0057): tightening is a monotonic overlay applied on top of the
-- project's active policy only after an explicit human promotion from shadow to enforced. Manual reset is the only path
-- that can lower a tightened tier. No existing table is altered.

CREATE TABLE approval_tightening_state (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  risk_type_id TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'shadow' CHECK (mode IN ('shadow', 'enforced')),
  shadow_since timestamptz NOT NULL DEFAULT now(),
  overlay jsonb,
  matched_prs INTEGER NOT NULL DEFAULT 0,
  false_tightening_events INTEGER NOT NULL DEFAULT 0,
  override_events INTEGER NOT NULL DEFAULT 0,
  promoted_at timestamptz,
  promoted_by TEXT,
  last_evaluated_at timestamptz,
  last_trigger jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, risk_type_id)
);

CREATE TABLE approval_tightening_observations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  risk_type_id TEXT NOT NULL,
  observed_at timestamptz NOT NULL,
  window_start timestamptz NOT NULL,
  window_end timestamptz NOT NULL,
  baseline_start timestamptz NOT NULL,
  baseline_end timestamptz NOT NULL,
  window_merged INTEGER NOT NULL DEFAULT 0,
  baseline_merged INTEGER NOT NULL DEFAULT 0,
  window_escapes INTEGER NOT NULL DEFAULT 0,
  baseline_escapes INTEGER NOT NULL DEFAULT 0,
  window_rate double precision,
  baseline_rate double precision,
  nightly_consecutive_failures INTEGER NOT NULL DEFAULT 0,
  triggered smallint NOT NULL DEFAULT 0 CHECK (triggered IN (0, 1)),
  trigger_reasons jsonb NOT NULL DEFAULT '[]',
  action TEXT NOT NULL DEFAULT 'none' CHECK (action IN ('none', 'tightened', 'manual_merge')),
  details jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX approval_tightening_observations_repo
  ON approval_tightening_observations(repository_id, risk_type_id, observed_at DESC, id DESC);

CREATE TABLE approval_tightening_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  risk_type_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('tightened', 'promoted', 'overridden')),
  actor_id TEXT,
  reason TEXT NOT NULL DEFAULT '',
  from_state jsonb NOT NULL DEFAULT '{}',
  to_state jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX approval_tightening_events_repo
  ON approval_tightening_events(repository_id, risk_type_id, created_at DESC, id DESC);

-- Escaped low-human-path PRs waiting for maintainer labeling. Confirmation creates one `outcome_escape` eval task in the
-- existing task bank; no model is called and the benchmark-private expected checks never appear in a response.
CREATE TABLE approval_escape_candidates (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  title TEXT NOT NULL DEFAULT '',
  base_ref TEXT NOT NULL DEFAULT '',
  head_ref TEXT NOT NULL DEFAULT '',
  head_sha TEXT,
  merge_commit_sha TEXT,
  merged_at timestamptz,
  changed_files INTEGER,
  additions INTEGER,
  deletions INTEGER,
  outcome_kinds jsonb NOT NULL DEFAULT '[]',
  attributions jsonb NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'dismissed')),
  resolved_by TEXT,
  resolved_at timestamptz,
  reason TEXT NOT NULL DEFAULT '',
  eval_set_id TEXT REFERENCES eval_sets(id) ON DELETE SET NULL,
  eval_task_id TEXT REFERENCES eval_tasks(id) ON DELETE SET NULL,
  detected_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (repository_id, pr_number)
);
CREATE INDEX approval_escape_candidates_repo_status
  ON approval_escape_candidates(repository_id, status, detected_at DESC, id DESC);

-- Optional alert destination: when set, one comment is posted to that issue/PR thread in the project's repository.
CREATE TABLE approval_alert_settings (
  repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
  tracked_comment_issue INTEGER CHECK (tracked_comment_issue IS NULL OR tracked_comment_issue > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by TEXT
);

-- PR Steward (#47): default-branch CI health gate and deferred automatic PR maintenance events.
-- Projects opt in with policies.steward_enabled (default off). Branch health and per-check states are
-- written from default-branch push/check webhooks; automatic PR maintenance events wait while paused.

ALTER TABLE policies
  ADD COLUMN steward_enabled integer NOT NULL DEFAULT 0 CHECK (steward_enabled IN (0,1));

CREATE TABLE steward_branch_health (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  branch TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','green','red')),
  paused smallint NOT NULL DEFAULT 0 CHECK (paused IN (0,1)),
  paused_at timestamptz,
  resumed_at timestamptz,
  reason TEXT NOT NULL DEFAULT '',
  required_checks text[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (repository_id, branch)
);

CREATE TABLE steward_check_states (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  branch TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  check_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('green','red')),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (repository_id, branch, head_sha, check_key)
);

CREATE TABLE steward_pending_events (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  event_key TEXT NOT NULL,
  event_type TEXT NOT NULL,
  object_number INTEGER,
  priority INTEGER NOT NULL DEFAULT 0,
  event jsonb NOT NULL,
  deferred_at timestamptz NOT NULL,
  PRIMARY KEY (repository_id, event_key)
);

CREATE INDEX steward_pending_events_resume
  ON steward_pending_events(repository_id, priority DESC, deferred_at ASC, event_key ASC);

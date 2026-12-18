-- Overview dashboards (#54 slice 2): per-project configurable "delivery" and "ops" dashboards.
-- Each dashboard keeps append-only revisions plus a head pointer; management-assistant previews live in
-- short-lived drafts so preview, apply and cancel are explicit and auditable. Internal-only: no public board
-- setting is read or written here.

CREATE TABLE overview_dashboard_heads (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  dashboard TEXT NOT NULL CHECK (dashboard IN ('delivery','ops')),
  active_revision INTEGER NOT NULL,
  updated_at timestamptz NOT NULL,
  updated_by TEXT,
  PRIMARY KEY (repository_id, dashboard)
);

CREATE TABLE overview_dashboard_revisions (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  dashboard TEXT NOT NULL CHECK (dashboard IN ('delivery','ops')),
  revision INTEGER NOT NULL,
  document jsonb NOT NULL,
  change_note TEXT NOT NULL DEFAULT '',
  actor_id TEXT,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, dashboard, revision)
);

CREATE TABLE overview_dashboard_drafts (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  dashboard TEXT NOT NULL CHECK (dashboard IN ('delivery','ops')),
  principal_id TEXT NOT NULL,
  base_revision INTEGER NOT NULL,
  document jsonb NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open','applied','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  applied_revision INTEGER
);

CREATE INDEX overview_dashboard_drafts_project
  ON overview_dashboard_drafts(repository_id, dashboard, principal_id, state, created_at DESC);

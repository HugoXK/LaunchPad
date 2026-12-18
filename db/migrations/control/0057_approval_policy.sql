-- Versioned approval policy configuration for #46 slice 1.
-- The policy lives only in the control plane (there is no repository-file override); the platform deterministic
-- safety floor is enforced by control-plane code and is not stored here.

CREATE TABLE approval_policy_revisions (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  document jsonb NOT NULL,
  change_note TEXT NOT NULL DEFAULT '',
  actor_id TEXT,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, revision)
);

CREATE TABLE approval_policy_heads (
  repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
  active_revision INTEGER NOT NULL CHECK (active_revision > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by TEXT,
  FOREIGN KEY (repository_id, active_revision) REFERENCES approval_policy_revisions(repository_id, revision)
);

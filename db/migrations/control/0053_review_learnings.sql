-- Review learnings (#51): project-level preferences distilled from trusted pull request review replies.
-- A learning is a candidate until confirmed (or written directly by an explicit maintainer directive when the
-- project's review_learning_mode is 'direct'); it carries its source PR and comment links, path scope, examples,
-- revision for console edits and soft deletion. Redline topics (credentials, workflow files, policy boundaries)
-- are refused before storage and again before injection (src/review/learnings.ts).
CREATE TABLE review_learnings (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
  summary text NOT NULL,
  scope_paths jsonb NOT NULL DEFAULT '[]'::jsonb,
  positive_example text NOT NULL DEFAULT '',
  negative_example text NOT NULL DEFAULT '',
  source_pr_url text NOT NULL DEFAULT '',
  source_pr_number integer,
  source_comment_url text NOT NULL DEFAULT '',
  source_actor text NOT NULL DEFAULT '',
  source_actor_id text NOT NULL DEFAULT '',
  source_mode text NOT NULL DEFAULT 'confirm' CHECK (source_mode IN ('confirm', 'direct')),
  source_event_key text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'disabled')),
  revision bigint NOT NULL DEFAULT 0,
  created_by text NOT NULL DEFAULT '',
  updated_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz,
  disabled_at timestamptz,
  deleted_at timestamptz,
  last_injected_at timestamptz,
  injection_count integer NOT NULL DEFAULT 0
);
CREATE INDEX review_learnings_repo_status ON review_learnings (repository_id, status, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX review_learnings_source_pr ON review_learnings (repository_id, source_pr_number) WHERE deleted_at IS NULL;
-- One event (a review comment or review) yields at most one candidate, even when a webhook delivery is retried.
CREATE UNIQUE INDEX review_learnings_source_event ON review_learnings (repository_id, source_event_key) WHERE source_event_key <> '';

-- How a trusted maintainer's explicit directive is applied: 'confirm' (default) stores a pending candidate for the
-- console; 'direct' stores an active learning immediately. Non-directive corrections always wait for confirmation.
ALTER TABLE policies ADD COLUMN review_learning_mode text NOT NULL DEFAULT 'confirm'
  CHECK (review_learning_mode IN ('confirm', 'direct'));

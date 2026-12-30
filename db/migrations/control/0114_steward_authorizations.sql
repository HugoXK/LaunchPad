-- #47: the consent that lets the steward help a person with their own pull request, and what the steward did about one.
-- A person consents per repository and per capability (watching a CI failure, syncing a conflict, fixing a simple review
-- remark), and the project must also have the steward switched on. Neither alone is enough: a decision reads both, and
-- reads them again right before any push, so a consent withdrawn a moment earlier stops the push. The tables belong to the
-- control plane alone. No earlier table is changed, and dropping these three leaves every other table untouched.

CREATE TABLE steward_authorizations (
  -- The GitHub numeric id of the person who consented: the id the author of a pull request carries, never a console account.
  github_user_id TEXT NOT NULL CHECK (length(github_user_id) BETWEEN 1 AND 64),
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  ci_failure_watch BOOLEAN NOT NULL DEFAULT false,
  conflict_sync BOOLEAN NOT NULL DEFAULT false,
  simple_review_fix BOOLEAN NOT NULL DEFAULT false,
  -- The console account that gave or last changed this consent, and when.
  updated_by TEXT NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (github_user_id, repository_id),
  -- A withdrawn consent is deleted, so a stored row always consents to something.
  CHECK (ci_failure_watch OR conflict_sync OR simple_review_fix)
);

-- What the steward decided or did about one pull request. Every decision is one row, refusals included, so the reason a
-- person was not helped is on record, and the budgets (per repository and hour, per pull request and day, consecutive
-- failures) are counted from these rows.
CREATE TABLE steward_actions (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  kind TEXT NOT NULL CHECK (kind IN ('ci_failure_watch', 'conflict_sync', 'simple_review_fix')),
  -- The author of the pull request, whose consent was read.
  github_user_id TEXT NOT NULL,
  -- The head the decision was made against. A push may land only while the head is still this one.
  head_sha TEXT CHECK (head_sha IS NULL OR head_sha ~ '^[0-9a-f]{40}$'),
  -- What the change was allowed to touch. It is written when a task is created, and read before a push keeps approvals.
  scope_tags jsonb NOT NULL DEFAULT '[]',
  -- `denied`: nothing was done. `suggested`: no push, a suggestion comment instead. `cancelled`: a queued action was
  -- dropped. `allowed`: the gates passed and the push may go on. `pushed` and `failed`: how the push itself ended.
  -- `unknown`: a write was sent whose outcome could not be confirmed, so it may have reached GitHub.
  result TEXT NOT NULL CHECK (result IN ('denied', 'suggested', 'cancelled', 'unknown', 'allowed', 'pushed', 'failed')),
  -- The complete reason of a refusal. A person is told only that the steward is not authorized.
  reason TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 64),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((result IN ('denied', 'suggested', 'cancelled', 'unknown')) = (reason IS NOT NULL))
);
-- The budgets count a repository's actions inside a time window, and one pull request's actions in order.
CREATE INDEX steward_actions_repository_time_idx ON steward_actions (repository_id, created_at);
CREATE INDEX steward_actions_pull_request_idx ON steward_actions (repository_id, pr_number, id);

-- A pull request the steward was told to leave alone. It is never resumed by itself: only a person resumes it.
CREATE TABLE steward_pr_pauses (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  paused_by TEXT NOT NULL,
  paused_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, pr_number)
);

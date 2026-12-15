-- Every pull request GitHub links to an Issue by a closing keyword (Closes/Fixes/Resolves #N), whoever opened it (#61).
-- The project Overview's Issue detail reads this projection; the pull_request webhook rewrites one PR's links on every
-- event, so an edited body adds and removes them, and a closed or merged PR keeps its rows with the state it ended in.
-- The repository and Issue are the link's identity: a PR and the Issue it closes live in the same repository.
CREATE TABLE pull_request_links (
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  issue_number bigint NOT NULL CHECK (issue_number > 0),
  pr_number bigint NOT NULL CHECK (pr_number > 0),
  title text NOT NULL DEFAULT '',
  state text NOT NULL CHECK (state IN ('open', 'merged', 'closed')),
  draft integer NOT NULL DEFAULT 0 CHECK (draft IN (0, 1)),
  author_login text,
  additions integer NOT NULL DEFAULT 0 CHECK (additions >= 0),
  deletions integer NOT NULL DEFAULT 0 CHECK (deletions >= 0),
  changed_files integer NOT NULL DEFAULT 0 CHECK (changed_files >= 0),
  head_sha text,
  base_ref text,
  head_ref text,
  mergeable integer CHECK (mergeable IN (0, 1)),
  mergeable_state text,
  url text NOT NULL DEFAULT '',
  pr_created_at timestamptz,
  pr_updated_at timestamptz,
  first_seen_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  PRIMARY KEY (repository_id, issue_number, pr_number)
);
-- An Issue's list: open first, then the state, newest activity last, which the read orders (src/board/pull-request-links.ts).
CREATE INDEX pull_request_links_issue ON pull_request_links (repository_id, issue_number, last_seen_at DESC, pr_number DESC);
-- Rewriting one PR's links when its body changes finds its rows by PR.
CREATE INDEX pull_request_links_pr ON pull_request_links (repository_id, pr_number);

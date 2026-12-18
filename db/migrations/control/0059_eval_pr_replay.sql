-- Real historical PR diff replay evaluation (#48 slice S1a).
-- A snapshot is the redacted, bounded diff of one pull request at one head SHA; snapshots are
-- content-addressed by (repository, PR, head SHA) and reused by later replay runs. Runs carry
-- their own result and usage ledgers, fully independent from production model_requests.

CREATE TABLE eval_pr_snapshots (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pr_number integer NOT NULL CHECK (pr_number > 0),
  head_sha text NOT NULL,
  files jsonb NOT NULL DEFAULT '[]',
  omitted_files jsonb NOT NULL DEFAULT '[]',
  truncated boolean NOT NULL DEFAULT false,
  stats jsonb NOT NULL DEFAULT '{}',
  fingerprint text NOT NULL,
  fetched_at timestamptz NOT NULL,
  UNIQUE (repository_id, pr_number, head_sha)
);
CREATE INDEX eval_pr_snapshots_pr ON eval_pr_snapshots(repository_id, pr_number, fetched_at DESC);

CREATE TABLE eval_replay_runs (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  set_id text NOT NULL REFERENCES eval_sets(id) ON DELETE CASCADE,
  model_id text NOT NULL,
  model_name text NOT NULL,
  target text NOT NULL DEFAULT 'ai_review',
  split text CHECK (split IS NULL OR split IN ('train', 'validation', 'test')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
  tasks_total integer NOT NULL DEFAULT 0,
  tasks_succeeded integer NOT NULL DEFAULT 0,
  tasks_failed integer NOT NULL DEFAULT 0,
  tasks_skipped integer NOT NULL DEFAULT 0,
  tasks_stale integer NOT NULL DEFAULT 0,
  tasks_ineligible integer NOT NULL DEFAULT 0,
  tasks_truncated integer NOT NULL DEFAULT 0,
  error text,
  created_at timestamptz NOT NULL,
  created_by text,
  started_at timestamptz,
  finished_at timestamptz
);
CREATE INDEX eval_replay_runs_repository ON eval_replay_runs(repository_id, created_at DESC);
CREATE INDEX eval_replay_runs_set ON eval_replay_runs(set_id, created_at DESC);
CREATE INDEX eval_replay_runs_running ON eval_replay_runs(id) WHERE status = 'running';

CREATE TABLE eval_replay_results (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES eval_replay_runs(id) ON DELETE CASCADE,
  task_id text NOT NULL,
  snapshot_id text REFERENCES eval_pr_snapshots(id) ON DELETE SET NULL,
  task_source text NOT NULL CHECK (task_source IN ('outcome', 'outcome_escape')),
  kind text NOT NULL CHECK (kind IN ('fault', 'safe')),
  split text NOT NULL CHECK (split IN ('train', 'validation', 'test')),
  target text NOT NULL DEFAULT 'ai_review',
  status text NOT NULL CHECK (status IN ('scored', 'failed', 'skipped')),
  eligible boolean NOT NULL DEFAULT true,
  skip_reason text CHECK (skip_reason IS NULL OR skip_reason IN ('stale_pr', 'ineligible', 'no_contract')),
  truncated boolean NOT NULL DEFAULT false,
  snapshot_fingerprint text,
  verdict text CHECK (verdict IS NULL OR verdict IN ('must_fix', 'clean')),
  passed integer,
  score double precision,
  layers text,
  observed text,
  error text,
  started_at timestamptz NOT NULL,
  finished_at timestamptz
);
CREATE INDEX eval_replay_results_run ON eval_replay_results(run_id, started_at, id);
CREATE INDEX eval_replay_results_task ON eval_replay_results(task_id);

CREATE TABLE eval_replay_usage (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES eval_replay_runs(id) ON DELETE CASCADE,
  task_id text,
  model_id text NOT NULL,
  model_name text NOT NULL,
  request_id text NOT NULL,
  requested_at timestamptz NOT NULL,
  duration_ms bigint,
  http_status integer,
  state text NOT NULL CHECK (state IN ('received', 'failed', 'timeout', 'cancelled')),
  input_tokens bigint,
  output_tokens bigint,
  cached_input_tokens bigint,
  currency text,
  input_per_million double precision,
  output_per_million double precision,
  cache_per_million double precision,
  cost double precision,
  error text
);
CREATE INDEX eval_replay_usage_run ON eval_replay_usage(run_id, requested_at, id);

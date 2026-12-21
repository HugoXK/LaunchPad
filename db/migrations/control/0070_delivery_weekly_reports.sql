-- Project-level deterministic Feishu delivery weekly report (#42 4b).
-- Pure additive tables: no existing table, API, permission or public-board projection changes.

CREATE TABLE delivery_weekly_report_settings (
  repository_id text PRIMARY KEY REFERENCES repositories (id) ON DELETE CASCADE,
  enabled bigint NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  chat_id text NOT NULL DEFAULT '',
  binding_id text NOT NULL DEFAULT '',
  weekday integer NOT NULL DEFAULT 1 CHECK (weekday BETWEEN 1 AND 7),
  send_time text NOT NULL DEFAULT '09:00',
  timezone text NOT NULL DEFAULT 'Asia/Shanghai',
  revision bigint NOT NULL DEFAULT 1,
  updated_by text,
  updated_at bigint NOT NULL
);

-- One run per project and report period (period_key = the week's Monday in the configured timezone,
-- YYYY-MM-DD). The unique key makes concurrent ticks and restarts idempotent; next_attempt_at and
-- attempts bound snapshot-generation retries without blocking ticks.
CREATE TABLE delivery_weekly_report_runs (
  id text PRIMARY KEY,
  repository_id text NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
  period_key text NOT NULL,
  state text NOT NULL CHECK (state IN ('queued', 'sent', 'failed', 'blocked', 'empty_data')),
  outbox_id text,
  error_code text,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at bigint NOT NULL DEFAULT 0,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (repository_id, period_key)
);
CREATE INDEX delivery_weekly_report_runs_repo_created ON delivery_weekly_report_runs (repository_id, created_at DESC);

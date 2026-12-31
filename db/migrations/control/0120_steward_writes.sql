-- #47: two columns on the steward's ledger that say what became of a write the steward made.
-- No earlier migration changes.

-- 1. The write exit's own refusal code. When the write exit raises instead of answering, the ledger already says that the
-- fate of the write is unknown (`result` is `unknown` and `reason` is `write_error`). This column keeps the code of a refusal
-- that is known to have left nothing written, so that the budgets can tell it from a write that may have reached GitHub.
-- Only a fixed code goes here, never the text of an exception. A row without a code is a write whose fate is not known.
ALTER TABLE steward_actions ADD COLUMN write_refusal_code TEXT;

-- A code belongs only to an unknown write that came from a raised refusal, and it is short enough to be one of the fixed codes.
ALTER TABLE steward_actions ADD CONSTRAINT steward_actions_write_refusal_code_check CHECK (
  write_refusal_code IS NULL
  OR (result = 'unknown' AND reason = 'write_error' AND length(write_refusal_code) BETWEEN 1 AND 64)
);

-- 2. What a write was: a push to the pull request's branch, or the suggestion comment left in place of a push. The
-- repository's hourly cap counts a push whose fate is unknown unless the write exit refused it with a code, and never
-- counts a comment, so the two have to be told apart on the row.
ALTER TABLE steward_actions ADD COLUMN write_kind TEXT;

-- Only a row that describes a write says what it was. A refusal, a cancellation and an allowance describe no write:
-- nothing had been written when they were recorded.
ALTER TABLE steward_actions ADD CONSTRAINT steward_actions_write_kind_check CHECK (
  write_kind IS NULL OR (write_kind IN ('push', 'comment') AND result IN ('suggested', 'unknown', 'pushed', 'failed'))
);

-- Every row written before this migration that is a suggestion was a comment. No push had been made, and the fate of an
-- older unknown write is not guessed at: such a row stays without a kind and counts towards no hour.
UPDATE steward_actions SET write_kind = 'comment' WHERE result = 'suggested';

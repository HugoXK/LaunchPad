-- #47: the write exit's own refusal code for a suggestion comment the steward could not send.
-- When the write exit raises instead of answering, the ledger already says that the fate of the comment is unknown
-- (`result` is `unknown` and `reason` is `write_error`). This column keeps the code of a refusal that is known to have left
-- nothing written, so that the budgets can tell it from a comment that may have reached GitHub. Only a fixed code goes here,
-- never the text of an exception. A row without a code is a write whose fate is not known. No earlier migration changes, and
-- no row is filled in: every row written before this migration stays without a code.

ALTER TABLE steward_actions ADD COLUMN write_refusal_code TEXT;

-- A code belongs only to an unknown write that came from a raised refusal, and it is short enough to be one of the fixed codes.
ALTER TABLE steward_actions ADD CONSTRAINT steward_actions_write_refusal_code_check CHECK (
  write_refusal_code IS NULL
  OR (result = 'unknown' AND reason = 'write_error' AND length(write_refusal_code) BETWEEN 1 AND 64)
);

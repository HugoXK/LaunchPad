-- #47: one column on the steward's ledger that says a write reached GitHub before this row was written.
-- No earlier migration changes.

-- The write exit answers a request that repeats a write it already sent with the answer it kept for that write
-- (`replayed`). Nothing new reaches GitHub, so such a write should use up none of the pull request's budget for the day.
-- The row is kept all the same, so that the ledger still says that the steward asked for the write.
ALTER TABLE steward_actions ADD COLUMN write_replayed BOOLEAN NOT NULL DEFAULT false;

-- Only a row that says a write went out, and went out well, can be a replay: the write exit answers a repeated request
-- from a write it sent before, never from one it refused or could not confirm.
ALTER TABLE steward_actions ADD CONSTRAINT steward_actions_write_replayed_check CHECK (
  NOT write_replayed OR (write_kind IS NOT NULL AND result IN ('suggested', 'pushed'))
);

-- #47: a row of the steward's ledger can say that the task's own guard stopped the write it describes.
-- Changes the list of results a row can have (0118) and the results a row that names a write can have (0120).

-- A write the task's guard stopped is neither a write that went out nor a failure. The steward cannot tell whether the
-- request left before the guard stopped it, so the row stays and uses up the budget like any write might. It never counts
-- towards the run of failures and never ends that run. The row keeps saying what the write was, so that the repository's
-- hour, which counts pushes and not comments, can count it.
ALTER TABLE steward_actions DROP CONSTRAINT steward_actions_result_check;
ALTER TABLE steward_actions ADD CONSTRAINT steward_actions_result_check CHECK (
  result IN ('denied', 'suggested', 'cancelled', 'unknown', 'allowed', 'pushed', 'failed', 'stopped')
);
ALTER TABLE steward_actions DROP CONSTRAINT steward_actions_write_kind_check;
ALTER TABLE steward_actions ADD CONSTRAINT steward_actions_write_kind_check CHECK (
  write_kind IS NULL OR (write_kind IN ('push', 'comment') AND result IN ('suggested', 'unknown', 'pushed', 'failed', 'stopped'))
);

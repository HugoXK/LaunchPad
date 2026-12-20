-- Aggregate-path indexes for #42 delivery observability reads. Additive only: no table or column changes.
-- Rollback: DROP INDEX IF EXISTS pr_metrics_repo_created, pr_metrics_repo_closed_unmerged, pr_metrics_repo_ready,
--   pr_events_repo_occurred, pr_events_changes_requested, pr_ai_findings_repo_created,
--   pr_outcomes_repo_active, commit_checks_repo_head_sha, pr_lifecycle_files_repo_pr,
--   pr_metrics_repo_fix_forward, pr_metrics_repo_reverted_by;
-- Existing 0046/0054 indexes (pr_metrics_repo_merged, pr_metrics_repo_effective_feedback, pr_metrics_repo_conflicted,
-- issue_metrics_repo_*, pr_gate_ci_repo_concluded) stay in place.
CREATE INDEX IF NOT EXISTS pr_metrics_repo_created
  ON pr_lifecycle_metrics(repository_id, created_at);
CREATE INDEX IF NOT EXISTS pr_metrics_repo_closed_unmerged
  ON pr_lifecycle_metrics(repository_id, closed_at)
  WHERE state = 'closed' AND closed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS pr_metrics_repo_ready
  ON pr_lifecycle_metrics(repository_id, ready_for_review_at)
  WHERE ready_for_review_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS pr_events_repo_occurred
  ON pr_lifecycle_events(repository_id, occurred_at, seq);
CREATE INDEX IF NOT EXISTS pr_ai_findings_repo_created
  ON pr_ai_review_findings(repository_id, created_at);
CREATE INDEX IF NOT EXISTS pr_events_changes_requested
  ON pr_lifecycle_events(repository_id, pr_number)
  WHERE event_type = 'human_changes_requested';
CREATE INDEX IF NOT EXISTS pr_outcomes_repo_active
  ON pr_outcome_attributions(repository_id, detected_at)
  WHERE confidence != 'manual_dismissed';
CREATE INDEX IF NOT EXISTS commit_checks_repo_head_sha
  ON commit_checks(repository_id, head_sha);
CREATE INDEX IF NOT EXISTS pr_lifecycle_files_repo_pr
  ON pr_lifecycle_files(repository_id, pr_number);
CREATE INDEX IF NOT EXISTS pr_metrics_repo_fix_forward
  ON pr_lifecycle_metrics(repository_id, fix_forward_of_pr_number)
  WHERE fix_forward_of_pr_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS pr_metrics_repo_reverted_by
  ON pr_lifecycle_metrics(repository_id, reverted_by_pr_number)
  WHERE reverted_by_pr_number IS NOT NULL;

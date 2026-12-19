-- #49 S2: one throttled in-place development progress card per task. Before the pull request exists the active card is
-- the Issue comment in issue_development_progress.comment_id; when the pull request opens it hands off once to the
-- existing single PR summary anchor (review_summaries) and the Issue comment is frozen. Additive columns only.
ALTER TABLE issue_development_progress ADD COLUMN handoff_pr bigint;
ALTER TABLE issue_development_progress ADD COLUMN handoff_at text;
ALTER TABLE issue_development_progress ADD COLUMN pr_card_sha text;
ALTER TABLE issue_development_progress ADD COLUMN card_written_at bigint NOT NULL DEFAULT 0;

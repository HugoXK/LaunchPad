-- Replay target adapters (#48 slice S1b): security scan and risk classifier targets.
-- target_version pins the output contract and adapter version that produced a run and each result,
-- so later contract changes remain comparable; S1a rows are backfilled with the ai_review contract.
-- out_of_scope marks a scored result excluded from the target's main metric denominator (for
-- example a non-security fault in a security scan run); scope_tags holds the risk-type labels
-- mapped from the private expected payload for per-risk denominators and is never returned raw.

ALTER TABLE eval_replay_runs ADD COLUMN target_version text NOT NULL DEFAULT 'ai_review.v1';
ALTER TABLE eval_replay_results ADD COLUMN target_version text NOT NULL DEFAULT 'ai_review.v1';
ALTER TABLE eval_replay_results ADD COLUMN out_of_scope boolean NOT NULL DEFAULT false;
ALTER TABLE eval_replay_results ADD COLUMN scope_tags jsonb NOT NULL DEFAULT '[]';

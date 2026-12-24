-- Voice messages of the management assistant (#56, section 3.3). Voice is an upload of its own kind on the same
-- management_resources table: the same sealed file, the same sweep, the same quotas and the same binding to a message.
-- The model never receives audio itself; it reads the transcript of an owner-initiated transcription, so the row
-- carries the transcript's state, and the sealed text only while the state is ready.

ALTER TABLE management_resources DROP CONSTRAINT management_resources_kind_check;
ALTER TABLE management_resources ADD CONSTRAINT management_resources_kind_check CHECK (kind IN ('image','audio'));

-- 'none' until the owner asks for a transcription. 'pending' marks the one request the owner started (a crash can
-- leave it behind; the next attempt after the pending window takes the row over). 'ready' keeps the sealed transcript
-- in the column below; 'failed' is a refusal the owner may retry. A picture stays 'none' forever.
ALTER TABLE management_resources ADD COLUMN transcript_state text NOT NULL DEFAULT 'none'
  CHECK (transcript_state IN ('none','pending','ready','failed'));
-- store.secrets.seal of the transcript's text under the resource's own id; null unless the state is 'ready', so the
-- plaintext of what was said never sits in the database, a log or a trajectory.
ALTER TABLE management_resources ADD COLUMN transcript_sealed text;

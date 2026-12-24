-- HTML documents of the management assistant (#56, section 3.4). A document is a resource of its own kind on the
-- same management_resources table: the same sealed file, the same quotas and the same sweep. What differs is who
-- may write one — the person uploading, and the assistant itself creating an artifact of the turn it is answering —
-- so the origin gains assistant_artifact, and a row the assistant writes is bound to that turn's message at
-- creation, never bound again.

ALTER TABLE management_resources DROP CONSTRAINT management_resources_origin_check;
ALTER TABLE management_resources ADD CONSTRAINT management_resources_origin_check CHECK (origin IN ('user_upload','assistant_artifact'));
ALTER TABLE management_resources DROP CONSTRAINT management_resources_kind_check;
ALTER TABLE management_resources ADD CONSTRAINT management_resources_kind_check CHECK (kind IN ('image','audio','html'));

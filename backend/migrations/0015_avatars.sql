-- Profile pictures for people and groups: a small square JPEG made by the
-- server (about 20 KB), kept here so backups include it. avatar_at changes
-- with every new picture, so browsers know when to fetch it again.
ALTER TABLE users
    ADD COLUMN avatar    BYTEA,
    ADD COLUMN avatar_at TIMESTAMPTZ;
ALTER TABLE conversations
    ADD COLUMN avatar    BYTEA,
    ADD COLUMN avatar_at TIMESTAMPTZ;

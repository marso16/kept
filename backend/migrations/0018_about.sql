-- A short line about yourself, a group's description, and a larger copy of
-- each picture for viewing it full screen (the small one stays for lists).
ALTER TABLE users
    ADD COLUMN about        TEXT CHECK (char_length(about) <= 140),
    ADD COLUMN avatar_large BYTEA;
ALTER TABLE conversations
    ADD COLUMN description  TEXT CHECK (char_length(description) <= 300),
    ADD COLUMN avatar_large BYTEA;

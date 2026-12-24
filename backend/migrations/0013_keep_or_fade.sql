-- Keep or fade. A chat can let new messages fade after a set time; each
-- message gets its own fade moment when it is sent, so changing the setting
-- never changes what was already promised. Kept messages never fade.
ALTER TABLE conversations
    ADD COLUMN fade_after_secs INT    CHECK (fade_after_secs > 0),
    ADD COLUMN fade_set_by     BIGINT REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE messages
    ADD COLUMN fade_at TIMESTAMPTZ,
    -- Kept by whom (NULL if that account is gone) and when; kept_at marks it kept.
    ADD COLUMN kept_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN kept_at TIMESTAMPTZ;

CREATE INDEX messages_fading ON messages (fade_at) WHERE fade_at IS NOT NULL AND kept_at IS NULL;
CREATE INDEX messages_kept ON messages (conversation_id, kept_at) WHERE kept_at IS NOT NULL;

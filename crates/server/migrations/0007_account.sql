-- Notifications belong to the device's session: signing that device out (or
-- the session expiring) also stops its notifications.
ALTER TABLE push_subscriptions
    ADD COLUMN session_hash TEXT REFERENCES sessions(token_hash) ON DELETE CASCADE;

CREATE INDEX sessions_by_user ON sessions (user_id);

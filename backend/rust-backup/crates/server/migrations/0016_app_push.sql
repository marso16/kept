-- Android app devices, notified through Firebase Cloud Messaging. Each device
-- has its own key: notifications are encrypted for it on the server and read
-- on the phone, so Google only sees that something was sent. Tied to the
-- device's session, so signing it out also stops its notifications.
CREATE TABLE app_push_devices (
    id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id      BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_hash TEXT        NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
    token        TEXT        NOT NULL UNIQUE,
    key          BYTEA       NOT NULL CHECK (length(key) = 32),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX app_push_devices_by_user ON app_push_devices (user_id);

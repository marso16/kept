-- Private by default: new accounts start with online status hidden, and read
-- receipts are a setting that starts off (both are reciprocal).
ALTER TABLE users ALTER COLUMN show_presence SET DEFAULT FALSE;
ALTER TABLE users ADD COLUMN show_read_receipts BOOLEAN NOT NULL DEFAULT FALSE;

-- Quiet hours, in minutes after local midnight, in the user's timezone.
ALTER TABLE users
    ADD COLUMN quiet_enabled BOOLEAN     NOT NULL DEFAULT FALSE,
    ADD COLUMN quiet_start   SMALLINT    NOT NULL DEFAULT 1320 CHECK (quiet_start BETWEEN 0 AND 1439),
    ADD COLUMN quiet_end     SMALLINT    NOT NULL DEFAULT 420 CHECK (quiet_end BETWEEN 0 AND 1439),
    ADD COLUMN timezone      TEXT        NOT NULL DEFAULT 'UTC',
    -- "Pause notifications" until this moment.
    ADD COLUMN quiet_until   TIMESTAMPTZ;

-- Contacts who may still notify the user while it is quiet.
CREATE TABLE break_through (
    user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    contact_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, contact_id)
);

-- Notifications held back while quiet, summarised once it ends.
CREATE TABLE quiet_missed (
    user_id         BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    conversation_id BIGINT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    messages        INT    NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, conversation_id)
);

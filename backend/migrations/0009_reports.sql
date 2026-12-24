-- Suspended accounts cannot sign in and lose every session.
ALTER TABLE users ADD COLUMN suspended_at TIMESTAMPTZ;

-- Reports keep a copy of the reported message and the reported name, so the
-- evidence survives the message (or the account) being deleted.
CREATE TABLE reports (
    id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    reporter_id       BIGINT      REFERENCES users(id) ON DELETE SET NULL,
    reporter_username TEXT        NOT NULL,
    reported_user_id  BIGINT      REFERENCES users(id) ON DELETE SET NULL,
    reported_username TEXT        NOT NULL,
    message_id        BIGINT      REFERENCES messages(id) ON DELETE SET NULL,
    reason            TEXT        NOT NULL
                      CHECK (reason IN ('spam', 'harassment', 'inappropriate', 'impersonation', 'other')),
    note              TEXT        NOT NULL DEFAULT '',
    message_body      TEXT,
    message_files     TEXT[]      NOT NULL DEFAULT '{}',
    message_sent_at   TIMESTAMPTZ,
    status            TEXT        NOT NULL DEFAULT 'open'
                      CHECK (status IN ('open', 'dismissed', 'actioned')),
    resolution        TEXT,
    resolved_by       TEXT,
    resolved_at       TIMESTAMPTZ,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (reporter_id, message_id)
);
CREATE INDEX reports_by_status ON reports (status, created_at);

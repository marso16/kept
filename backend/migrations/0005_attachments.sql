-- Files stored in object storage. An upload belongs to a conversation right
-- away and to a message once it is sent; unsent uploads are cleaned up later.
CREATE TABLE attachments (
    id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    conversation_id BIGINT      NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    uploader_id     BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    message_id      BIGINT      REFERENCES messages(id) ON DELETE CASCADE,
    object_key      TEXT        NOT NULL UNIQUE,
    file_name       TEXT        NOT NULL,
    mime            TEXT        NOT NULL,
    size_bytes      BIGINT      NOT NULL,
    -- Images only: original dimensions, and whether a thumbnail exists.
    width           INT,
    height          INT,
    has_thumb       BOOLEAN     NOT NULL DEFAULT FALSE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX attachments_by_message ON attachments (message_id);
CREATE INDEX attachments_unsent ON attachments (created_at) WHERE message_id IS NULL;

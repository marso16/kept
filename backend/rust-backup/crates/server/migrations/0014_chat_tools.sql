-- Pinned messages, shown at the top of the chat. Deleting a message unpins it.
ALTER TABLE messages
    ADD COLUMN pinned_at TIMESTAMPTZ,
    ADD COLUMN pinned_by BIGINT REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX messages_pinned ON messages (conversation_id, pinned_at) WHERE pinned_at IS NOT NULL;

-- Who a message mentions (@username), for notifications and the chat list.
CREATE TABLE message_mentions (
    message_id BIGINT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (message_id, user_id)
);
CREATE INDEX message_mentions_user ON message_mentions (user_id, message_id);

-- Written now, sent later. Text only: uploads are cleaned up after a day.
CREATE TABLE scheduled_messages (
    id              BIGSERIAL   PRIMARY KEY,
    conversation_id BIGINT      NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    sender_id       BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body            TEXT        NOT NULL,
    reply_to        BIGINT      REFERENCES messages(id) ON DELETE SET NULL,
    send_at         TIMESTAMPTZ NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX scheduled_due ON scheduled_messages (send_at);
CREATE INDEX scheduled_by_sender ON scheduled_messages (sender_id, conversation_id);

-- Polls and shared lists, each carried by a message (its body is the question
-- or the list's name). Items are poll options or list entries.
CREATE TABLE polls (
    id         BIGSERIAL   PRIMARY KEY,
    message_id BIGINT      NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
    kind       TEXT        NOT NULL CHECK (kind IN ('poll', 'list')),
    multiple   BOOLEAN     NOT NULL DEFAULT FALSE,
    closed_at  TIMESTAMPTZ
);
CREATE TABLE poll_items (
    id         BIGSERIAL   PRIMARY KEY,
    poll_id    BIGINT      NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
    text       TEXT        NOT NULL,
    added_by   BIGINT      REFERENCES users(id) ON DELETE SET NULL,
    -- Lists only: ticked off, by whom.
    done_by    BIGINT      REFERENCES users(id) ON DELETE SET NULL,
    done_at    TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX poll_items_poll ON poll_items (poll_id, id);
CREATE TABLE poll_votes (
    item_id    BIGINT      NOT NULL REFERENCES poll_items(id) ON DELETE CASCADE,
    user_id    BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (item_id, user_id)
);

-- Calm additions: one daily digest instead of a notification per message,
-- and whether being mentioned breaks through quiet hours.
ALTER TABLE users
    ADD COLUMN digest_enabled         BOOLEAN  NOT NULL DEFAULT FALSE,
    ADD COLUMN digest_time            SMALLINT NOT NULL DEFAULT 1080 CHECK (digest_time BETWEEN 0 AND 1439),
    ADD COLUMN digest_sent_at         TIMESTAMPTZ,
    ADD COLUMN mentions_break_through BOOLEAN  NOT NULL DEFAULT FALSE;

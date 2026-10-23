-- Replies, edits and deletes.
ALTER TABLE messages ADD COLUMN reply_to BIGINT REFERENCES messages(id) ON DELETE SET NULL;
ALTER TABLE messages ADD COLUMN edited_at TIMESTAMPTZ;
ALTER TABLE messages ADD COLUMN deleted_at TIMESTAMPTZ;

-- The newest message from `peer_id` that `user_id` has read.
CREATE TABLE read_marks (
    user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    peer_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    last_read_id BIGINT NOT NULL,
    PRIMARY KEY (user_id, peer_id)
);

-- Everything sent before this feature counts as read.
INSERT INTO read_marks (user_id, peer_id, last_read_id)
SELECT recipient_id, sender_id, MAX(id)
FROM messages
GROUP BY recipient_id, sender_id;

-- Presence. Hiding it is reciprocal: you then cannot see others' either.
ALTER TABLE users ADD COLUMN show_presence BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN last_seen_at TIMESTAMPTZ;

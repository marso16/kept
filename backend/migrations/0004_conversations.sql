-- Conversations become their own table so a chat can have more than two people.
CREATE TABLE conversations (
    id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind        TEXT        NOT NULL CHECK (kind IN ('direct', 'group')),
    title       TEXT,
    -- For direct chats, the two people (lower id first), so each pair has one chat.
    direct_low  BIGINT      REFERENCES users(id) ON DELETE CASCADE,
    direct_high BIGINT      REFERENCES users(id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((kind = 'direct') = (direct_low IS NOT NULL AND direct_high IS NOT NULL)),
    CHECK (kind = 'direct' OR title IS NOT NULL),
    UNIQUE (direct_low, direct_high)
);

CREATE TABLE conversation_members (
    conversation_id BIGINT      NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_id         BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role            TEXT        NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
    -- Newest message in this conversation the member has read.
    last_read_id    BIGINT      NOT NULL DEFAULT 0,
    joined_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX conversation_members_by_user ON conversation_members (user_id);

-- Every pair that already talked gets a direct conversation.
INSERT INTO conversations (kind, direct_low, direct_high, created_at)
SELECT 'direct', LEAST(sender_id, recipient_id), GREATEST(sender_id, recipient_id), MIN(sent_at)
FROM messages
GROUP BY LEAST(sender_id, recipient_id), GREATEST(sender_id, recipient_id);

INSERT INTO conversation_members (conversation_id, user_id)
SELECT id, direct_low FROM conversations
UNION
SELECT id, direct_high FROM conversations;

ALTER TABLE messages ADD COLUMN conversation_id BIGINT REFERENCES conversations(id) ON DELETE CASCADE;
UPDATE messages m SET conversation_id = c.id
FROM conversations c
WHERE c.direct_low = LEAST(m.sender_id, m.recipient_id)
  AND c.direct_high = GREATEST(m.sender_id, m.recipient_id);
ALTER TABLE messages ALTER COLUMN conversation_id SET NOT NULL;

-- Read marks move onto the membership.
UPDATE conversation_members cm SET last_read_id = rm.last_read_id
FROM read_marks rm, conversations c
WHERE c.id = cm.conversation_id
  AND rm.user_id = cm.user_id
  AND c.direct_low = LEAST(rm.user_id, rm.peer_id)
  AND c.direct_high = GREATEST(rm.user_id, rm.peer_id);
DROP TABLE read_marks;

-- The recipient is now whoever else is in the conversation.
ALTER TABLE messages DROP COLUMN recipient_id;
CREATE INDEX messages_by_conversation ON messages (conversation_id, id);

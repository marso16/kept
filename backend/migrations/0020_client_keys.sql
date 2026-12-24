-- A key the sending device makes up for each message, so a message sent again
-- after a lost connection is stored once (the second send returns the first).
ALTER TABLE messages ADD COLUMN client_key TEXT;
CREATE UNIQUE INDEX messages_client_key ON messages (sender_id, client_key)
    WHERE client_key IS NOT NULL;

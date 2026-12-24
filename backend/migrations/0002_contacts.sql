-- A handle is "username.NNNN": people can only find each other by the exact handle.
ALTER TABLE users ADD COLUMN discriminator SMALLINT;
-- Secret code for the user's invite link; rotating it revokes the old link.
ALTER TABLE users ADD COLUMN invite_code TEXT;

UPDATE users
SET discriminator = floor(random() * 10000)::SMALLINT,
    invite_code = substr(md5(random()::TEXT || id::TEXT), 1, 12);

ALTER TABLE users
    ALTER COLUMN discriminator SET NOT NULL,
    ALTER COLUMN invite_code SET NOT NULL,
    ADD CONSTRAINT users_discriminator_range CHECK (discriminator BETWEEN 0 AND 9999);

CREATE UNIQUE INDEX users_invite_code ON users (invite_code);

-- One row per pair of users, whoever asked first.
CREATE TABLE contacts (
    requester_id BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    addressee_id BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status       TEXT        NOT NULL CHECK (status IN ('pending', 'accepted', 'declined', 'blocked')),
    blocked_by   BIGINT      REFERENCES users(id) ON DELETE CASCADE,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (requester_id <> addressee_id),
    CHECK ((status = 'blocked') = (blocked_by IS NOT NULL))
);

CREATE UNIQUE INDEX contacts_pair
    ON contacts (LEAST(requester_id, addressee_id), GREATEST(requester_id, addressee_id));
CREATE INDEX contacts_by_addressee ON contacts (addressee_id);
CREATE INDEX contacts_by_requester ON contacts (requester_id, created_at);

-- People who already exchanged messages keep being able to.
INSERT INTO contacts (requester_id, addressee_id, status)
SELECT DISTINCT LEAST(sender_id, recipient_id), GREATEST(sender_id, recipient_id), 'accepted'
FROM messages
WHERE sender_id <> recipient_id
ON CONFLICT DO NOTHING;

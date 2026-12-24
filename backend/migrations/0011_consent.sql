-- Extra invite links next to the permanent one in users.invite_code: they can
-- work for a limited number of people and/or until a moment in time.
CREATE TABLE invites (
    id         BIGSERIAL   PRIMARY KEY,
    owner_id   BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code       TEXT        NOT NULL UNIQUE,
    -- NULL means any number of people.
    max_uses   INT         CHECK (max_uses > 0),
    uses       INT         NOT NULL DEFAULT 0,
    -- NULL means it never expires.
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX invites_owner ON invites (owner_id);

-- The short note sent with a contact request; cleared once the request is answered.
ALTER TABLE contacts ADD COLUMN note TEXT;

-- What `user_id` allows one contact to do. No row means everything is allowed.
CREATE TABLE boundaries (
    user_id      BIGINT  NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    contact_id   BIGINT  NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    allow_groups BOOLEAN NOT NULL DEFAULT TRUE,
    allow_status BOOLEAN NOT NULL DEFAULT TRUE,
    PRIMARY KEY (user_id, contact_id)
);

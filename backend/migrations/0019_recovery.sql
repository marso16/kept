-- One-time recovery codes: a way back in after forgetting the password.
-- Only a hash of each code is stored; a used code is deleted.
CREATE TABLE recovery_codes (
    user_id    BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash  TEXT        NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, code_hash)
);

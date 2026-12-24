-- End-to-end encryption. Each account has a key pair made on its device; the
-- private key is stored here only locked ("key_box") with a key derived on the
-- device from the password (which no longer reaches the server: devices send
-- a separate secret derived from it). Each chat has keys ("epochs"), locked for
-- every member with their public key; a new epoch is needed whenever the
-- members change. Messages are sealed on the device ("kx1:" bodies).

-- kdf: 'legacy' (password sent as is) or 'v1' (device-derived secret).
ALTER TABLE users
    ADD COLUMN kdf        TEXT NOT NULL DEFAULT 'legacy' CHECK (kdf IN ('legacy', 'v1')),
    ADD COLUMN kdf_salt   TEXT,
    ADD COLUMN public_key TEXT,
    ADD COLUMN key_box    TEXT;

-- A recovery code also unlocks a copy of the private key.
ALTER TABLE recovery_codes ADD COLUMN key_box TEXT;

-- The chat's current key epoch; NULL until one is made, and again whenever
-- the members change.
ALTER TABLE conversations ADD COLUMN key_epoch INTEGER;

CREATE TABLE conversation_keys (
    conversation_id BIGINT      NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    epoch           INTEGER     NOT NULL CHECK (epoch > 0),
    user_id         BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    wrapped         TEXT        NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (conversation_id, epoch, user_id)
);

CREATE FUNCTION members_changed() RETURNS trigger AS $$
BEGIN
    UPDATE conversations SET key_epoch = NULL
    WHERE id = COALESCE(NEW.conversation_id, OLD.conversation_id);
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER conversation_members_rekey
    AFTER INSERT OR DELETE ON conversation_members
    FOR EACH ROW EXECUTE FUNCTION members_changed();

-- Live locations keep their sealed position in the message body.
ALTER TABLE message_locations
    ALTER COLUMN lat_e6 DROP NOT NULL,
    ALTER COLUMN lon_e6 DROP NOT NULL;

-- A stable secret for answers about accounts that do not exist (so they
-- look like real ones).
CREATE TABLE server_secrets (
    name  TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
INSERT INTO server_secrets (name, value)
VALUES ('prelogin', encode(sha256((random()::text || clock_timestamp()::text)::bytea), 'hex'));

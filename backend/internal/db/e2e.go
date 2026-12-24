package db

import (
	"context"
	"slices"

	"github.com/jackc/pgx/v5"
)

// Keys for end-to-end encryption. The server keeps public keys, private keys
// only locked by the devices, and chat keys locked for each member.

// ServerSecret is a stable server secret, made by a migration.
func (d *DB) ServerSecret(ctx context.Context, name string) (string, error) {
	var v string
	err := d.pool.QueryRow(ctx, "SELECT value FROM server_secrets WHERE name = $1", name).Scan(&v)
	return v, err
}

type AccountKeys struct {
	Kdf       string
	Salt      *string
	PublicKey *string
	KeyBox    *string
}

func (d *DB) AccountKeys(ctx context.Context, userID int64) (AccountKeys, error) {
	var k AccountKeys
	err := d.pool.QueryRow(ctx,
		"SELECT kdf, kdf_salt, public_key, key_box FROM users WHERE id = $1", userID).
		Scan(&k.Kdf, &k.Salt, &k.PublicKey, &k.KeyBox)
	return k, err
}

// Prelogin: the account's kdf and salt by name; found is false for no such account.
func (d *DB) Prelogin(ctx context.Context, username string) (kdf string, salt *string, found bool, err error) {
	err = d.pool.QueryRow(ctx,
		"SELECT kdf, kdf_salt FROM users WHERE lower(username) = lower($1)", username).Scan(&kdf, &salt)
	if err == pgx.ErrNoRows {
		return "", nil, false, nil
	}
	return kdf, salt, err == nil, err
}

// RecoveryRow is a recovery code's hash and the private key locked with it.
type RecoveryRow struct {
	Hash   string
	KeyBox string
}

// SetAccountKeys gives an account its keys (and the new password secret);
// its recovery codes are replaced by recovery.
func (d *DB) SetAccountKeys(ctx context.Context, userID int64, passwordHash, salt, publicKey, keyBox string, recovery []RecoveryRow) error {
	return pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx,
			`UPDATE users SET kdf = 'v1', password_hash = $2, kdf_salt = $3, public_key = $4, key_box = $5
			 WHERE id = $1`, userID, passwordHash, salt, publicKey, keyBox); err != nil {
			return err
		}
		return replaceRecovery(ctx, tx, userID, recovery)
	})
}

// SetPasswordAndBox: a new password for an account with keys, and the
// private key locked again with it.
func (d *DB) SetPasswordAndBox(ctx context.Context, userID int64, passwordHash, salt, keyBox string) error {
	_, err := d.pool.Exec(ctx,
		"UPDATE users SET password_hash = $2, kdf_salt = $3, key_box = $4 WHERE id = $1",
		userID, passwordHash, salt, keyBox)
	return err
}

func (d *DB) SetRecoveryKeys(ctx context.Context, userID int64, recovery []RecoveryRow) error {
	return pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		return replaceRecovery(ctx, tx, userID, recovery)
	})
}

func replaceRecovery(ctx context.Context, tx pgx.Tx, userID int64, recovery []RecoveryRow) error {
	if _, err := tx.Exec(ctx, "DELETE FROM recovery_codes WHERE user_id = $1", userID); err != nil {
		return err
	}
	for _, r := range recovery {
		if _, err := tx.Exec(ctx,
			"INSERT INTO recovery_codes (user_id, code_hash, key_box) VALUES ($1, $2, $3)",
			userID, r.Hash, r.KeyBox); err != nil {
			return err
		}
	}
	return nil
}

// RecoveryBox: the private key locked with a recovery code, if the code is unused.
func (d *DB) RecoveryBox(ctx context.Context, userID int64, codeHash string) (*string, error) {
	var box *string
	err := d.pool.QueryRow(ctx,
		"SELECT key_box FROM recovery_codes WHERE user_id = $1 AND code_hash = $2",
		userID, codeHash).Scan(&box)
	if err == pgx.ErrNoRows {
		return nil, nil
	}
	return box, err
}

type MemberKeyRow struct {
	ID        int64
	Username  string
	PublicKey *string
}

// MemberKeys: members of a chat and their public keys (nil: no keys yet).
func (d *DB) MemberKeys(ctx context.Context, conversationID int64) ([]MemberKeyRow, error) {
	return queryAll(ctx, d.pool, func(r pgx.Rows) (MemberKeyRow, error) {
		var m MemberKeyRow
		err := r.Scan(&m.ID, &m.Username, &m.PublicKey)
		return m, err
	}, `SELECT u.id, u.username, u.public_key FROM conversation_members cm
	    JOIN users u ON u.id = cm.user_id
	    WHERE cm.conversation_id = $1 ORDER BY u.username`, conversationID)
}

func (d *DB) NewestEpoch(ctx context.Context, conversationID int64) (int32, error) {
	var n *int32
	err := d.pool.QueryRow(ctx,
		"SELECT max(epoch) FROM conversation_keys WHERE conversation_id = $1", conversationID).Scan(&n)
	if n == nil {
		return 0, err
	}
	return *n, err
}

func (d *DB) CurrentEpoch(ctx context.Context, conversationID int64) (*int32, error) {
	var n *int32
	err := d.pool.QueryRow(ctx, "SELECT key_epoch FROM conversations WHERE id = $1", conversationID).Scan(&n)
	if err == pgx.ErrNoRows {
		return nil, nil
	}
	return n, err
}

type EpochKeyRow struct {
	Epoch   int32
	Wrapped string
}

// MyConversationKeys: my locked copies of a chat's keys, every epoch I was in.
func (d *DB) MyConversationKeys(ctx context.Context, conversationID, userID int64) ([]EpochKeyRow, error) {
	return queryAll(ctx, d.pool, func(r pgx.Rows) (EpochKeyRow, error) {
		var k EpochKeyRow
		err := r.Scan(&k.Epoch, &k.Wrapped)
		return k, err
	}, `SELECT epoch, wrapped FROM conversation_keys
	    WHERE conversation_id = $1 AND user_id = $2 ORDER BY epoch`, conversationID, userID)
}

type WrappedFor struct {
	UserID  int64
	Wrapped string
}

// AddConversationKey stores a new key epoch, locked for exactly the current
// members, and makes it current. refused is the reason when someone else
// just made one, or the members are not the ones given.
func (d *DB) AddConversationKey(ctx context.Context, conversationID int64, epoch int32, keys []WrappedFor) (refused string, err error) {
	err = pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		// One new epoch at a time per chat.
		if _, err := tx.Exec(ctx, "SELECT id FROM conversations WHERE id = $1 FOR UPDATE", conversationID); err != nil {
			return err
		}
		var newest *int32
		if err := tx.QueryRow(ctx,
			"SELECT max(epoch) FROM conversation_keys WHERE conversation_id = $1", conversationID).Scan(&newest); err != nil {
			return err
		}
		next := int32(1)
		if newest != nil {
			next = *newest + 1
		}
		if epoch != next {
			refused = "someone just made new keys for this chat"
			return nil
		}
		members, err := queryAll(ctx, tx, scanInt64,
			"SELECT user_id FROM conversation_members WHERE conversation_id = $1", conversationID)
		if err != nil {
			return err
		}
		given := make([]int64, 0, len(keys))
		for _, k := range keys {
			given = append(given, k.UserID)
		}
		slices.Sort(members)
		slices.Sort(given)
		given = slices.Compact(given)
		if !slices.Equal(members, given) || len(given) != len(keys) {
			refused = "the keys must be for exactly the chat's members"
			return nil
		}
		for _, k := range keys {
			if _, err := tx.Exec(ctx,
				`INSERT INTO conversation_keys (conversation_id, epoch, user_id, wrapped)
				 VALUES ($1, $2, $3, $4)`, conversationID, epoch, k.UserID, k.Wrapped); err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, "UPDATE conversations SET key_epoch = $2 WHERE id = $1", conversationID, epoch)
		return err
	})
	if refused != "" {
		return refused, nil
	}
	return "", err
}

// PurgeUnsealed deletes every message that is not sealed (from before
// end-to-end encryption), with what hangs off them; returns their files.
func (d *DB) PurgeUnsealed(ctx context.Context) (int64, []FileKeys, error) {
	var gone int64
	var files []FileKeys
	err := pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		var err error
		if files, err = queryAll(ctx, tx, scanFileKeys,
			`SELECT a.object_key, a.has_thumb FROM attachments a
			 LEFT JOIN messages m ON m.id = a.message_id
			 WHERE a.message_id IS NULL OR m.body NOT LIKE 'kx1:%'`); err != nil {
			return err
		}
		for _, q := range []string{
			`DELETE FROM attachments a USING messages m
			 WHERE a.message_id = m.id AND m.body NOT LIKE 'kx1:%'`,
			"DELETE FROM attachments WHERE message_id IS NULL",
			// Replies to deleted messages keep pointing nowhere harmlessly.
			`UPDATE messages SET reply_to = NULL
			 WHERE reply_to IN (SELECT id FROM messages WHERE body NOT LIKE 'kx1:%')`,
		} {
			if _, err := tx.Exec(ctx, q); err != nil {
				return err
			}
		}
		tag, err := tx.Exec(ctx, "DELETE FROM messages WHERE body NOT LIKE 'kx1:%'")
		if err != nil {
			return err
		}
		gone = tag.RowsAffected()
		_, err = tx.Exec(ctx, "DELETE FROM scheduled_messages WHERE body NOT LIKE 'kx1:%'")
		return err
	})
	return gone, files, err
}

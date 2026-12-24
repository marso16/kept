package db

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// CreateUser returns nil if the username is taken (case-insensitively).
func (d *DB) CreateUser(ctx context.Context, username, passwordHash string, discriminator int16, inviteCode string) (*User, error) {
	var u User
	err := d.pool.QueryRow(ctx,
		`INSERT INTO users (username, password_hash, discriminator, invite_code)
		 VALUES ($1, $2, $3, $4) RETURNING id, username`,
		username, passwordHash, discriminator, inviteCode).Scan(&u.ID, &u.Username)
	if IsUniqueViolation(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &u, nil
}

// UserWithPasswordHash: the account and its stored password hash, by name.
func (d *DB) UserWithPasswordHash(ctx context.Context, username string) (*User, string, error) {
	var u User
	var hash string
	err := d.pool.QueryRow(ctx,
		"SELECT id, username, password_hash FROM users WHERE lower(username) = lower($1)",
		username).Scan(&u.ID, &u.Username, &hash)
	p, err := optional(u, err)
	return p, hash, err
}

func (d *DB) UserByID(ctx context.Context, id int64) (*User, error) {
	return d.userQuery(ctx, "SELECT id, username FROM users WHERE id = $1", id)
}

func (d *DB) UserByName(ctx context.Context, username string) (*User, error) {
	return d.userQuery(ctx, "SELECT id, username FROM users WHERE lower(username) = lower($1)", username)
}

func (d *DB) UserByHandle(ctx context.Context, username string, discriminator int16) (*User, error) {
	return d.userQuery(ctx,
		"SELECT id, username FROM users WHERE lower(username) = lower($1) AND discriminator = $2",
		username, discriminator)
}

func (d *DB) UserByInviteCode(ctx context.Context, code string) (*User, error) {
	return d.userQuery(ctx, "SELECT id, username FROM users WHERE invite_code = $1", code)
}

type ProfileFields struct {
	Discriminator    int16
	InviteCode       string
	ShowPresence     bool
	ShowReadReceipts bool
}

func (d *DB) ProfileFields(ctx context.Context, userID int64) (ProfileFields, error) {
	var p ProfileFields
	err := d.pool.QueryRow(ctx,
		`SELECT discriminator, invite_code, show_presence, show_read_receipts
		 FROM users WHERE id = $1`, userID).
		Scan(&p.Discriminator, &p.InviteCode, &p.ShowPresence, &p.ShowReadReceipts)
	return p, err
}

func (d *DB) SetDiscriminator(ctx context.Context, userID int64, discriminator int16) error {
	_, err := d.pool.Exec(ctx, "UPDATE users SET discriminator = $2 WHERE id = $1", userID, discriminator)
	return err
}

func (d *DB) SetShowPresence(ctx context.Context, userID int64, show bool) error {
	_, err := d.pool.Exec(ctx, "UPDATE users SET show_presence = $2 WHERE id = $1", userID, show)
	return err
}

// TouchLastSeen records when a user's last connection closed (Unix ms).
func (d *DB) TouchLastSeen(ctx context.Context, userID int64) (int64, error) {
	var ms int64
	err := d.pool.QueryRow(ctx,
		`UPDATE users SET last_seen_at = now() WHERE id = $1
		 RETURNING (extract(epoch FROM last_seen_at) * 1000)::BIGINT`, userID).Scan(&ms)
	return ms, err
}

func (d *DB) PasswordHash(ctx context.Context, userID int64) (string, error) {
	var h string
	err := d.pool.QueryRow(ctx, "SELECT password_hash FROM users WHERE id = $1", userID).Scan(&h)
	return h, err
}

func (d *DB) SetPassword(ctx context.Context, userID int64, hash string) error {
	_, err := d.pool.Exec(ctx, "UPDATE users SET password_hash = $2 WHERE id = $1", userID, hash)
	return err
}

func (d *DB) SetInviteCode(ctx context.Context, userID int64, code string) error {
	_, err := d.pool.Exec(ctx, "UPDATE users SET invite_code = $2 WHERE id = $1", userID, code)
	return err
}

// ---------- sessions ----------

func (d *DB) CreateSession(ctx context.Context, userID int64, tokenHash, label string) error {
	_, err := d.pool.Exec(ctx,
		"INSERT INTO sessions (token_hash, user_id, label) VALUES ($1, $2, $3)",
		tokenHash, userID, label)
	return err
}

// TouchSession marks the session as used now (when a device connects).
func (d *DB) TouchSession(ctx context.Context, tokenHash string) error {
	_, err := d.pool.Exec(ctx,
		`UPDATE sessions SET last_seen = now()
		 WHERE token_hash = $1 AND last_seen < now() - INTERVAL '1 minute'`, tokenHash)
	return err
}

type SessionRow struct {
	TokenHash  string
	Label      string
	SignedInAt int64
	LastSeen   int64
}

// SessionsOf: the user's live sessions, most recently used first.
func (d *DB) SessionsOf(ctx context.Context, userID int64) ([]SessionRow, error) {
	return queryAll(ctx, d.pool, func(r pgx.Rows) (SessionRow, error) {
		var s SessionRow
		err := r.Scan(&s.TokenHash, &s.Label, &s.SignedInAt, &s.LastSeen)
		return s, err
	}, `SELECT token_hash, label,
	           (extract(epoch FROM created_at) * 1000)::BIGINT,
	           (extract(epoch FROM last_seen) * 1000)::BIGINT
	    FROM sessions
	    WHERE user_id = $1 AND created_at > now() - INTERVAL '30 days'
	    ORDER BY last_seen DESC`, userID)
}

// UserBySession: sessions last 30 days from sign-in; suspended accounts have none.
func (d *DB) UserBySession(ctx context.Context, tokenHash string) (*User, error) {
	return d.userQuery(ctx,
		`SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id
		 WHERE s.token_hash = $1 AND s.created_at > now() - INTERVAL '30 days'
		   AND u.suspended_at IS NULL`, tokenHash)
}

func (d *DB) DeleteSession(ctx context.Context, tokenHash string) error {
	_, err := d.pool.Exec(ctx, "DELETE FROM sessions WHERE token_hash = $1", tokenHash)
	return err
}

func (d *DB) CountOtherSessions(ctx context.Context, userID int64, keep string) (int64, error) {
	var n int64
	err := d.pool.QueryRow(ctx,
		`SELECT count(*) FROM sessions
		 WHERE user_id = $1 AND token_hash <> $2 AND created_at > now() - INTERVAL '30 days'`,
		userID, keep).Scan(&n)
	return n, err
}

// DeleteOtherSessions signs out every other device (their push subscriptions go with them).
func (d *DB) DeleteOtherSessions(ctx context.Context, userID int64, keep string) (int64, error) {
	tag, err := d.pool.Exec(ctx, "DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2", userID, keep)
	return tag.RowsAffected(), err
}

func (d *DB) DeleteExpiredSessions(ctx context.Context) (int64, error) {
	tag, err := d.pool.Exec(ctx, "DELETE FROM sessions WHERE created_at <= now() - INTERVAL '30 days'")
	return tag.RowsAffected(), err
}

// DeleteAllSessions signs out every device (the account was taken back with a code).
func (d *DB) DeleteAllSessions(ctx context.Context, userID int64) error {
	_, err := d.pool.Exec(ctx, "DELETE FROM sessions WHERE user_id = $1", userID)
	return err
}

// ---------- recovery codes ----------

// SetRecoveryCodes replaces every recovery code the user had with these hashes.
func (d *DB) SetRecoveryCodes(ctx context.Context, userID int64, hashes []string) error {
	return pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "DELETE FROM recovery_codes WHERE user_id = $1", userID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx,
			"INSERT INTO recovery_codes (user_id, code_hash) SELECT $1, unnest($2::text[])",
			userID, hashes)
		return err
	})
}

func (d *DB) RecoveryCodesLeft(ctx context.Context, userID int64) (int64, error) {
	var n int64
	err := d.pool.QueryRow(ctx, "SELECT count(*) FROM recovery_codes WHERE user_id = $1", userID).Scan(&n)
	return n, err
}

// TakeRecoveryCode uses up a code; true if it was one of the user's unused codes.
func (d *DB) TakeRecoveryCode(ctx context.Context, userID int64, hash string) (bool, error) {
	tag, err := d.pool.Exec(ctx,
		"DELETE FROM recovery_codes WHERE user_id = $1 AND code_hash = $2", userID, hash)
	return tag.RowsAffected() == 1, err
}

// ---------- deleting an account ----------

// AccountFootprint is what has to be cleaned up or announced when a user
// deletes their account.
type AccountFootprint struct {
	Groups []int64
	// Direct conversations and the other person in each.
	Direct []DirectPartner
	// Everyone with a contact row involving the user (any status).
	Contacts []int64
	// Files the user uploaded, and every file in their direct conversations.
	Files []FileKeys
}

type DirectPartner struct {
	Conversation int64
	Partner      int64
}

func scanInt64(r pgx.Rows) (int64, error) {
	var v int64
	err := r.Scan(&v)
	return v, err
}

func (d *DB) AccountFootprint(ctx context.Context, userID int64) (AccountFootprint, error) {
	var f AccountFootprint
	var err error
	if f.Groups, err = queryAll(ctx, d.pool, scanInt64,
		`SELECT c.id FROM conversation_members cm
		 JOIN conversations c ON c.id = cm.conversation_id
		 WHERE cm.user_id = $1 AND c.kind = 'group'`, userID); err != nil {
		return f, err
	}
	if f.Direct, err = queryAll(ctx, d.pool, func(r pgx.Rows) (DirectPartner, error) {
		var p DirectPartner
		err := r.Scan(&p.Conversation, &p.Partner)
		return p, err
	}, `SELECT id, CASE WHEN direct_low = $1 THEN direct_high ELSE direct_low END
	    FROM conversations
	    WHERE kind = 'direct' AND (direct_low = $1 OR direct_high = $1)`, userID); err != nil {
		return f, err
	}
	if f.Contacts, err = queryAll(ctx, d.pool, scanInt64,
		`SELECT CASE WHEN requester_id = $1 THEN addressee_id ELSE requester_id END
		 FROM contacts WHERE requester_id = $1 OR addressee_id = $1`, userID); err != nil {
		return f, err
	}
	f.Files, err = queryAll(ctx, d.pool, scanFileKeys,
		`SELECT a.object_key, a.has_thumb FROM attachments a
		 WHERE a.uploader_id = $1
		    OR a.conversation_id IN (
		        SELECT id FROM conversations
		        WHERE kind = 'direct' AND (direct_low = $1 OR direct_high = $1))`, userID)
	return f, err
}

// DeleteAccount removes the user and everything that is theirs. Leave groups
// first, so ownership is handed over.
func (d *DB) DeleteAccount(ctx context.Context, userID int64) error {
	return pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "DELETE FROM messages WHERE sender_id = $1", userID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "DELETE FROM users WHERE id = $1", userID)
		return err
	})
}

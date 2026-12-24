package db

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// Calm mode: quiet hours, pauses, break-through and receipts.

// QuietRow is one user's quiet settings, and whether a given sender may break through.
type QuietRow struct {
	UserID       int64
	QuietEnabled bool
	QuietStart   int16
	QuietEnd     int16
	Timezone     string
	// Unix milliseconds; notifications are paused until then.
	QuietUntil    *int64
	BreaksThrough bool
	// Messages wait for one daily digest at DigestTime (minutes after local midnight).
	DigestEnabled bool
	DigestTime    int16
	// Unix milliseconds of the last digest sent.
	DigestSentAt         *int64
	MentionsBreakThrough bool
}

const quietColumns = `u.id, u.quiet_enabled, u.quiet_start, u.quiet_end, u.timezone,
    (extract(epoch FROM u.quiet_until) * 1000)::BIGINT,
    u.digest_enabled, u.digest_time, u.mentions_break_through,
    (extract(epoch FROM u.digest_sent_at) * 1000)::BIGINT`

func scanQuiet(r pgx.Rows) (QuietRow, error) {
	var q QuietRow
	err := r.Scan(&q.UserID, &q.QuietEnabled, &q.QuietStart, &q.QuietEnd, &q.Timezone, &q.QuietUntil,
		&q.DigestEnabled, &q.DigestTime, &q.MentionsBreakThrough, &q.DigestSentAt, &q.BreaksThrough)
	return q, err
}

func (d *DB) QuietSettings(ctx context.Context, userID int64) (QuietRow, error) {
	rows, err := queryAll(ctx, d.pool, scanQuiet,
		"SELECT "+quietColumns+", false FROM users u WHERE u.id = $1", userID)
	if err != nil {
		return QuietRow{}, err
	}
	if len(rows) == 0 {
		return QuietRow{}, pgx.ErrNoRows
	}
	return rows[0], nil
}

// QuietFor: quiet settings of each recipient, and whether sender is on their
// break-through list while still being their contact.
func (d *DB) QuietFor(ctx context.Context, recipients []int64, sender int64) ([]QuietRow, error) {
	return queryAll(ctx, d.pool, scanQuiet,
		"SELECT "+quietColumns+`,
		        EXISTS (SELECT 1 FROM break_through b WHERE b.user_id = u.id AND b.contact_id = $2)
		        AND EXISTS (
		            SELECT 1 FROM contacts c
		            WHERE LEAST(c.requester_id, c.addressee_id) = LEAST(u.id, $2::BIGINT)
		              AND GREATEST(c.requester_id, c.addressee_id) = GREATEST(u.id, $2::BIGINT)
		              AND c.status = 'accepted')
		 FROM users u WHERE u.id = ANY($1)`, recipients, sender)
}

func (d *DB) SetQuietHours(ctx context.Context, userID int64, enabled bool, start, end int16, timezone string) error {
	_, err := d.pool.Exec(ctx,
		`UPDATE users SET quiet_enabled = $2, quiet_start = $3, quiet_end = $4, timezone = $5
		 WHERE id = $1`, userID, enabled, start, end, timezone)
	return err
}

// SetQuietUntil pauses notifications until untilMs; nil resumes them.
func (d *DB) SetQuietUntil(ctx context.Context, userID int64, untilMs *int64) error {
	_, err := d.pool.Exec(ctx,
		`UPDATE users SET quiet_until =
		     CASE WHEN $2::BIGINT IS NULL THEN NULL ELSE to_timestamp($2::BIGINT / 1000.0) END
		 WHERE id = $1`, userID, untilMs)
	return err
}

func (d *DB) ReadReceipts(ctx context.Context, userID int64) (bool, error) {
	var show bool
	err := d.pool.QueryRow(ctx, "SELECT show_read_receipts FROM users WHERE id = $1", userID).Scan(&show)
	return show, err
}

func (d *DB) SetReadReceipts(ctx context.Context, userID int64, show bool) error {
	_, err := d.pool.Exec(ctx, "UPDATE users SET show_read_receipts = $2 WHERE id = $1", userID, show)
	return err
}

// ReceiptAudience: members who get reader's read receipts in a conversation,
// only when both share receipts.
func (d *DB) ReceiptAudience(ctx context.Context, conversationID, reader int64) ([]int64, error) {
	return queryAll(ctx, d.pool, scanInt64,
		`SELECT cm.user_id FROM conversation_members cm
		 JOIN users u ON u.id = cm.user_id
		 JOIN users r ON r.id = $2
		 WHERE cm.conversation_id = $1 AND cm.user_id <> $2
		   AND u.show_read_receipts AND r.show_read_receipts`, conversationID, reader)
}

func (d *DB) ConversationIDs(ctx context.Context, userID int64) ([]int64, error) {
	return queryAll(ctx, d.pool, scanInt64,
		"SELECT conversation_id FROM conversation_members WHERE user_id = $1", userID)
}

func scanString(r pgx.Rows) (string, error) {
	var s string
	err := r.Scan(&s)
	return s, err
}

func (d *DB) BreakThroughNames(ctx context.Context, userID int64) ([]string, error) {
	return queryAll(ctx, d.pool, scanString,
		`SELECT u.username FROM break_through b JOIN users u ON u.id = b.contact_id
		 WHERE b.user_id = $1 ORDER BY lower(u.username)`, userID)
}

func (d *DB) SetBreakThrough(ctx context.Context, userID, contactID int64, on bool) error {
	sql := "DELETE FROM break_through WHERE user_id = $1 AND contact_id = $2"
	if on {
		sql = "INSERT INTO break_through (user_id, contact_id) VALUES ($1, $2) ON CONFLICT DO NOTHING"
	}
	_, err := d.pool.Exec(ctx, sql, userID, contactID)
	return err
}

func (d *DB) RecordMissed(ctx context.Context, userID, conversationID int64) error {
	_, err := d.pool.Exec(ctx,
		`INSERT INTO quiet_missed (user_id, conversation_id, messages) VALUES ($1, $2, 1)
		 ON CONFLICT (user_id, conversation_id)
		 DO UPDATE SET messages = quiet_missed.messages + 1`, userID, conversationID)
	return err
}

func (d *DB) UsersWithMissed(ctx context.Context) ([]int64, error) {
	return queryAll(ctx, d.pool, scanInt64, "SELECT DISTINCT user_id FROM quiet_missed")
}

type Missed struct {
	ConversationID int64
	Messages       int32
}

// TakeMissed: held-back message counts per conversation, cleared as they are read.
func (d *DB) TakeMissed(ctx context.Context, userID int64) ([]Missed, error) {
	return queryAll(ctx, d.pool, func(r pgx.Rows) (Missed, error) {
		var m Missed
		err := r.Scan(&m.ConversationID, &m.Messages)
		return m, err
	}, "DELETE FROM quiet_missed WHERE user_id = $1 RETURNING conversation_id, messages", userID)
}

// ChatNames: what the user calls each chat: the group's name, or the other person's.
func (d *DB) ChatNames(ctx context.Context, userID int64, ids []int64) (map[int64]string, error) {
	type row struct {
		id   int64
		name string
	}
	rows, err := queryAll(ctx, d.pool, func(r pgx.Rows) (row, error) {
		var x row
		err := r.Scan(&x.id, &x.name)
		return x, err
	}, `SELECT c.id, COALESCE(c.title, (
	        SELECT u.username FROM conversation_members cm JOIN users u ON u.id = cm.user_id
	        WHERE cm.conversation_id = c.id AND cm.user_id <> $1 LIMIT 1), 'a chat')
	    FROM conversations c WHERE c.id = ANY($2)`, userID, ids)
	if err != nil {
		return nil, err
	}
	out := make(map[int64]string, len(rows))
	for _, x := range rows {
		out[x.id] = x.name
	}
	return out, nil
}

func (d *DB) SetDigest(ctx context.Context, userID int64, enabled bool, time int16, timezone *string) error {
	_, err := d.pool.Exec(ctx,
		`UPDATE users SET digest_enabled = $2, digest_time = $3, timezone = COALESCE($4, timezone)
		 WHERE id = $1`, userID, enabled, time, timezone)
	return err
}

func (d *DB) MarkDigestSent(ctx context.Context, userID int64) error {
	_, err := d.pool.Exec(ctx, "UPDATE users SET digest_sent_at = now() WHERE id = $1", userID)
	return err
}

func (d *DB) SetMentionsBreakThrough(ctx context.Context, userID int64, on bool) error {
	_, err := d.pool.Exec(ctx, "UPDATE users SET mentions_break_through = $2 WHERE id = $1", userID, on)
	return err
}

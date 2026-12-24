package db

import (
	"context"

	"github.com/jackc/pgx/v5"

	"kept/internal/proto"
)

// Profile pictures of people and groups.

// AvatarImage is a stored picture and its version (Unix ms).
type AvatarImage struct {
	JPEG    []byte
	Version int64
}

// Pictures: a small copy for lists and a large one for full screen.
type Pictures struct {
	Small []byte
	Large []byte
}

// SetUserAvatar sets (or with nil removes) a person's picture; returns the new version.
func (d *DB) SetUserAvatar(ctx context.Context, userID int64, p *Pictures) (*int64, error) {
	var small, large []byte
	if p != nil {
		small, large = p.Small, p.Large
	}
	var version *int64
	err := d.pool.QueryRow(ctx,
		`UPDATE users SET avatar = $2, avatar_large = $3,
		        avatar_at = CASE WHEN $2::BYTEA IS NULL THEN NULL ELSE now() END
		 WHERE id = $1
		 RETURNING (extract(epoch FROM avatar_at) * 1000)::BIGINT`, userID, small, large).Scan(&version)
	return version, err
}

func (d *DB) SetGroupAvatar(ctx context.Context, conversationID int64, p *Pictures) error {
	var small, large []byte
	if p != nil {
		small, large = p.Small, p.Large
	}
	_, err := d.pool.Exec(ctx,
		`UPDATE conversations SET avatar = $2, avatar_large = $3,
		        avatar_at = CASE WHEN $2::BYTEA IS NULL THEN NULL ELSE now() END
		 WHERE id = $1 AND kind = 'group'`, conversationID, small, large)
	return err
}

func (d *DB) avatar(ctx context.Context, table string, id int64, large bool) (*AvatarImage, error) {
	var a AvatarImage
	err := d.pool.QueryRow(ctx,
		`SELECT CASE WHEN $2::BOOLEAN THEN COALESCE(avatar_large, avatar) ELSE avatar END,
		        (extract(epoch FROM avatar_at) * 1000)::BIGINT FROM `+table+`
		 WHERE id = $1 AND avatar IS NOT NULL`, id, large).Scan(&a.JPEG, &a.Version)
	return optional(a, err)
}

// UserAvatar: large is the full-screen copy when there is one (pictures from
// before it existed have none).
func (d *DB) UserAvatar(ctx context.Context, userID int64, large bool) (*AvatarImage, error) {
	return d.avatar(ctx, "users", userID, large)
}

func (d *DB) GroupAvatar(ctx context.Context, conversationID int64, large bool) (*AvatarImage, error) {
	return d.avatar(ctx, "conversations", conversationID, large)
}

func (d *DB) AvatarVersion(ctx context.Context, userID int64) (*int64, error) {
	var v *int64
	err := d.pool.QueryRow(ctx,
		"SELECT (extract(epoch FROM avatar_at) * 1000)::BIGINT FROM users WHERE id = $1", userID).Scan(&v)
	return v, err
}

// CanSeeAvatar: who may see owner's picture: themselves, their contacts,
// people they share a chat with, and someone they sent a contact request to.
func (d *DB) CanSeeAvatar(ctx context.Context, viewer, owner int64) (bool, error) {
	var ok bool
	err := d.pool.QueryRow(ctx,
		`SELECT $1::BIGINT = $2::BIGINT
		     OR EXISTS (
		         SELECT 1 FROM contacts c
		         WHERE LEAST(c.requester_id, c.addressee_id) = LEAST($1::BIGINT, $2::BIGINT)
		           AND GREATEST(c.requester_id, c.addressee_id) = GREATEST($1::BIGINT, $2::BIGINT)
		           AND (c.status = 'accepted'
		                OR (c.status = 'pending' AND c.requester_id = $2::BIGINT)))
		     OR EXISTS (
		         SELECT 1 FROM conversation_members a
		         JOIN conversation_members b ON b.conversation_id = a.conversation_id
		         WHERE a.user_id = $1::BIGINT AND b.user_id = $2::BIGINT)`, viewer, owner).Scan(&ok)
	return ok, err
}

func (d *DB) SetAbout(ctx context.Context, userID int64, about *string) error {
	_, err := d.pool.Exec(ctx, "UPDATE users SET about = $2 WHERE id = $1", userID, about)
	return err
}

func (d *DB) About(ctx context.Context, userID int64) (*string, error) {
	var a *string
	err := d.pool.QueryRow(ctx, "SELECT about FROM users WHERE id = $1", userID).Scan(&a)
	return a, err
}

func (d *DB) SetDescription(ctx context.Context, conversationID int64, text *string) error {
	_, err := d.pool.Exec(ctx, "UPDATE conversations SET description = $2 WHERE id = $1 AND kind = 'group'", conversationID, text)
	return err
}

// ---------- reports ----------

// Related: whether the two have anything to do with each other: a contact
// row of any kind (requests and blocks included) or a shared conversation.
func (d *DB) Related(ctx context.Context, a, b int64) (bool, error) {
	var ok bool
	err := d.pool.QueryRow(ctx,
		`SELECT EXISTS (
		     SELECT 1 FROM contacts WHERE `+pair+`)
		 OR EXISTS (
		     SELECT 1 FROM conversation_members x
		     JOIN conversation_members y ON y.conversation_id = x.conversation_id
		     WHERE x.user_id = $1::BIGINT AND y.user_id = $2::BIGINT)`, a, b).Scan(&ok)
	return ok, err
}

// InsertReport returns false if this person already reported this message.
func (d *DB) InsertReport(ctx context.Context, reporter, reported User, message *proto.Message, reason, note string) (bool, error) {
	files := []string{}
	var messageID, sentAt *int64
	var body *string
	if message != nil {
		for _, a := range message.Attachments {
			files = append(files, a.Name)
		}
		messageID, sentAt, body = &message.ID, &message.SentAt, &message.Body
	}
	tag, err := d.pool.Exec(ctx,
		`INSERT INTO reports (reporter_id, reporter_username, reported_user_id, reported_username,
		                      message_id, reason, note, message_body, message_files, message_sent_at)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
		         CASE WHEN $10::BIGINT IS NULL THEN NULL ELSE to_timestamp($10::BIGINT / 1000.0) END)
		 ON CONFLICT (reporter_id, message_id) DO NOTHING`,
		reporter.ID, reporter.Username, reported.ID, reported.Username,
		messageID, reason, note, body, files, sentAt)
	return tag.RowsAffected() == 1, err
}

// Reports: newest first; status nil lists every report.
func (d *DB) Reports(ctx context.Context, status *string) ([]proto.ReportView, error) {
	return queryAll(ctx, d.pool, func(r pgx.Rows) (proto.ReportView, error) {
		var v proto.ReportView
		err := r.Scan(&v.ID, &v.Reporter, &v.Reported, &v.ReportedSuspended, &v.Reason, &v.Note,
			&v.MessageID, &v.MessageBody, &v.MessageFiles, &v.MessageSentAt, &v.MessageGone,
			&v.Status, &v.Resolution, &v.ResolvedBy, &v.CreatedAt)
		if v.MessageFiles == nil {
			v.MessageFiles = []string{}
		}
		return v, err
	}, `SELECT r.id, r.reporter_username, r.reported_username,
	           COALESCE(u.suspended_at IS NOT NULL, false),
	           r.reason, r.note, r.message_id, r.message_body, r.message_files,
	           (extract(epoch FROM r.message_sent_at) * 1000)::BIGINT,
	           (r.message_body IS NOT NULL AND (m.id IS NULL OR m.deleted_at IS NOT NULL)),
	           r.status, r.resolution, r.resolved_by,
	           (extract(epoch FROM r.created_at) * 1000)::BIGINT
	    FROM reports r
	    LEFT JOIN users u ON u.id = r.reported_user_id
	    LEFT JOIN messages m ON m.id = r.message_id
	    WHERE ($1::TEXT IS NULL OR r.status = $1)
	    ORDER BY r.created_at DESC
	    LIMIT 200`, status)
}

// ReportTarget is what a moderator acts on.
type ReportTarget struct {
	ReportedUserID *int64
	MessageID      *int64
}

func (d *DB) ReportTarget(ctx context.Context, id int64) (*ReportTarget, error) {
	var t ReportTarget
	err := d.pool.QueryRow(ctx, "SELECT reported_user_id, message_id FROM reports WHERE id = $1", id).
		Scan(&t.ReportedUserID, &t.MessageID)
	return optional(t, err)
}

func (d *DB) ResolveReport(ctx context.Context, id int64, status, resolution, by string) error {
	_, err := d.pool.Exec(ctx,
		`UPDATE reports SET status = $2, resolution = $3, resolved_by = $4, resolved_at = now()
		 WHERE id = $1`, id, status, resolution, by)
	return err
}

func (d *DB) IsSuspended(ctx context.Context, userID int64) (bool, error) {
	var s bool
	err := d.pool.QueryRow(ctx, "SELECT suspended_at IS NOT NULL FROM users WHERE id = $1", userID).Scan(&s)
	return s, err
}

// SuspendUser suspends the account and ends every session (their notifications too).
func (d *DB) SuspendUser(ctx context.Context, userID int64) error {
	return pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "UPDATE users SET suspended_at = now() WHERE id = $1", userID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "DELETE FROM sessions WHERE user_id = $1", userID)
		return err
	})
}

func (d *DB) UnsuspendUser(ctx context.Context, userID int64) error {
	_, err := d.pool.Exec(ctx, "UPDATE users SET suspended_at = NULL WHERE id = $1", userID)
	return err
}

package db

import (
	"context"

	"github.com/jackc/pgx/v5"

	"kept/internal/proto"
)

// Messages written now and sent later.

const scheduledSelect = `
    SELECT s.id, s.conversation_id, s.body,
           (extract(epoch FROM s.send_at) * 1000)::BIGINT,
           (extract(epoch FROM s.created_at) * 1000)::BIGINT,
           q.id, qs.username,
           CASE WHEN q.deleted_at IS NULL THEN left(q.body, 160) ELSE '' END,
           q.deleted_at IS NOT NULL
    FROM scheduled_messages s
    LEFT JOIN messages q ON q.id = s.reply_to
    LEFT JOIN users qs ON qs.id = q.sender_id`

func scanScheduled(r pgx.Rows) (proto.ScheduledMessage, error) {
	var s proto.ScheduledMessage
	var replyID *int64
	var replyFrom, replyBody *string
	var replyDeleted *bool
	err := r.Scan(&s.ID, &s.ConversationID, &s.Body, &s.SendAt, &s.CreatedAt,
		&replyID, &replyFrom, &replyBody, &replyDeleted)
	if replyID != nil && replyFrom != nil {
		p := proto.ReplyPreview{ID: *replyID, From: *replyFrom}
		if replyBody != nil {
			p.Body = *replyBody
		}
		if replyDeleted != nil {
			p.Deleted = *replyDeleted
		}
		s.ReplyTo = &p
	}
	return s, err
}

// DueMessage is a scheduled message whose time has come.
type DueMessage struct {
	ID             int64
	ConversationID int64
	SenderID       int64
	Body           string
	ReplyTo        *int64
}

func scanDue(r pgx.Rows) (DueMessage, error) {
	var m DueMessage
	err := r.Scan(&m.ID, &m.ConversationID, &m.SenderID, &m.Body, &m.ReplyTo)
	return m, err
}

func (d *DB) InsertScheduled(ctx context.Context, conversationID, senderID int64, body string, replyTo *int64, sendAtMs int64) (int64, error) {
	var id int64
	err := d.pool.QueryRow(ctx,
		`INSERT INTO scheduled_messages (conversation_id, sender_id, body, reply_to, send_at)
		 VALUES ($1, $2, $3, $4, to_timestamp($5::BIGINT / 1000.0))
		 RETURNING id`, conversationID, senderID, body, replyTo, sendAtMs).Scan(&id)
	return id, err
}

// ScheduledIn: the sender's waiting messages in a chat, soonest first.
func (d *DB) ScheduledIn(ctx context.Context, senderID, conversationID int64) ([]proto.ScheduledMessage, error) {
	return queryAll(ctx, d.pool, scanScheduled,
		scheduledSelect+` WHERE s.sender_id = $1 AND s.conversation_id = $2
		 ORDER BY s.send_at, s.id`, senderID, conversationID)
}

func (d *DB) ScheduledCount(ctx context.Context, senderID int64) (int64, error) {
	var n int64
	err := d.pool.QueryRow(ctx, "SELECT count(*) FROM scheduled_messages WHERE sender_id = $1", senderID).Scan(&n)
	return n, err
}

// TakeScheduled removes one of the sender's scheduled messages and returns it.
func (d *DB) TakeScheduled(ctx context.Context, id, senderID int64) (*DueMessage, error) {
	rows, err := queryAll(ctx, d.pool, scanDue,
		`DELETE FROM scheduled_messages WHERE id = $1 AND sender_id = $2
		 RETURNING id, conversation_id, sender_id, body, reply_to`, id, senderID)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return &rows[0], nil
}

// Reschedule moves one of the sender's scheduled messages; returns its chat if found.
func (d *DB) Reschedule(ctx context.Context, id, senderID, sendAtMs int64) (*int64, error) {
	var conv int64
	err := d.pool.QueryRow(ctx,
		`UPDATE scheduled_messages SET send_at = to_timestamp($3::BIGINT / 1000.0)
		 WHERE id = $1 AND sender_id = $2
		 RETURNING conversation_id`, id, senderID, sendAtMs).Scan(&conv)
	return optional(conv, err)
}

// TakeDue removes and returns messages whose time has come, oldest first.
// Safe to run from several places at once: each message is taken only once.
func (d *DB) TakeDue(ctx context.Context, limit int64) ([]DueMessage, error) {
	return queryAll(ctx, d.pool, scanDue,
		`DELETE FROM scheduled_messages WHERE id IN (
		     SELECT id FROM scheduled_messages WHERE send_at <= now()
		     ORDER BY send_at LIMIT $1 FOR UPDATE SKIP LOCKED)
		 RETURNING id, conversation_id, sender_id, body, reply_to`, limit)
}

// SearchMessages: messages matching a tsquery, newest first, only in
// conversations the user belongs to (optionally just one of them).
func (d *DB) SearchMessages(ctx context.Context, userID int64, tsquery string, conversation, before *int64, limit int64) ([]proto.Message, error) {
	return d.loadMessages(ctx,
		"SELECT "+messageColumns+" FROM messages m "+messageJoins+`
		 WHERE m.search @@ to_tsquery('simple', $2)
		   AND m.deleted_at IS NULL
		   AND m.conversation_id IN
		       (SELECT conversation_id FROM conversation_members WHERE user_id = $1)
		   AND ($3::BIGINT IS NULL OR m.conversation_id = $3)
		   AND m.id < $4
		 ORDER BY m.id DESC
		 LIMIT $5`, userID, tsquery, conversation, beforeOrMax(before), limit)
}

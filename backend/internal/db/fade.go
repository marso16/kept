package db

import (
	"context"

	"github.com/jackc/pgx/v5"

	"kept/internal/proto"
)

// FadedMessage is one message removed by a fading pass.
type FadedMessage struct {
	ConversationID int64
	ID             int64
}

// Faded: messages removed by one fading pass, and the files to delete with them.
type Faded struct {
	Messages []FadedMessage
	Files    []FileKeys
}

func (d *DB) SetFade(ctx context.Context, conversationID int64, seconds *int32, setBy int64) error {
	_, err := d.pool.Exec(ctx,
		`UPDATE conversations
		 SET fade_after_secs = $2, fade_set_by = CASE WHEN $2::INTEGER IS NULL THEN NULL ELSE $3::BIGINT END
		 WHERE id = $1`, conversationID, seconds, setBy)
	return err
}

// SetKept puts a message on the Kept shelf (by: who kept it) or takes it off (nil).
func (d *DB) SetKept(ctx context.Context, id int64, by *int64) error {
	_, err := d.pool.Exec(ctx,
		`UPDATE messages
		 SET kept_by = $2, kept_at = CASE WHEN $2::BIGINT IS NULL THEN NULL ELSE now() END
		 WHERE id = $1`, id, by)
	return err
}

// KeptMessages: the chat's Kept shelf, most recently kept first.
func (d *DB) KeptMessages(ctx context.Context, conversationID int64) ([]proto.Message, error) {
	return d.loadMessages(ctx,
		"SELECT "+messageColumns+" FROM messages m "+messageJoins+`
		 WHERE m.conversation_id = $1 AND m.kept_at IS NOT NULL
		 ORDER BY m.kept_at DESC
		 LIMIT 500`, conversationID)
}

// TakeFaded deletes up to limit messages whose time is up (never kept ones),
// for real: text, reactions and file records go with them.
func (d *DB) TakeFaded(ctx context.Context, limit int64) (Faded, error) {
	var out Faded
	err := pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		var err error
		out.Messages, err = queryAll(ctx, tx, func(r pgx.Rows) (FadedMessage, error) {
			var m FadedMessage
			err := r.Scan(&m.ConversationID, &m.ID)
			return m, err
		}, `SELECT conversation_id, id FROM messages
		    WHERE fade_at <= now() AND kept_at IS NULL
		    ORDER BY fade_at
		    LIMIT $1
		    FOR UPDATE SKIP LOCKED`, limit)
		if err != nil || len(out.Messages) == 0 {
			return err
		}
		ids := make([]int64, 0, len(out.Messages))
		for _, m := range out.Messages {
			ids = append(ids, m.ID)
		}
		if out.Files, err = queryAll(ctx, tx, scanFileKeys,
			"DELETE FROM attachments WHERE message_id = ANY($1) RETURNING object_key, has_thumb", ids); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "DELETE FROM messages WHERE id = ANY($1)", ids)
		return err
	})
	return out, err
}

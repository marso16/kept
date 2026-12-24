package db

import (
	"context"
	"math"

	"github.com/jackc/pgx/v5"

	"kept/internal/proto"
)

// messageColumns: a message m, its sender s and the quoted message q (sent
// by qs). Deleted messages come back with an empty body.
const messageColumns = `
    m.id, m.conversation_id, s.username,
    CASE WHEN m.deleted_at IS NULL THEN m.body ELSE '' END,
    (extract(epoch FROM m.sent_at) * 1000)::BIGINT,
    (extract(epoch FROM m.edited_at) * 1000)::BIGINT,
    m.deleted_at IS NOT NULL,
    q.id, qs.username,
    CASE WHEN q.deleted_at IS NOT NULL THEN ''
         -- Sealed text only opens whole; the device shortens it.
         WHEN q.body LIKE 'kx1:%' THEN q.body
         ELSE left(q.body, 160) END,
    q.deleted_at IS NOT NULL,
    (extract(epoch FROM m.fade_at) * 1000)::BIGINT,
    m.kept_at IS NOT NULL, ks.username,
    m.pinned_at IS NOT NULL, ps.username`

const messageJoins = `
    JOIN users s ON s.id = m.sender_id
    LEFT JOIN messages q ON q.id = m.reply_to
    LEFT JOIN users qs ON qs.id = q.sender_id
    LEFT JOIN users ks ON ks.id = m.kept_by
    LEFT JOIN users ps ON ps.id = m.pinned_by`

func scanMessage(r pgx.Rows) (proto.Message, error) {
	var m proto.Message
	var replyID *int64
	var replyFrom, replyBody *string
	var replyDeleted *bool
	err := r.Scan(&m.ID, &m.ConversationID, &m.From, &m.Body, &m.SentAt, &m.EditedAt, &m.Deleted,
		&replyID, &replyFrom, &replyBody, &replyDeleted,
		&m.FadeAt, &m.Kept, &m.KeptBy, &m.Pinned, &m.PinnedBy)
	if replyID != nil && replyFrom != nil {
		p := proto.ReplyPreview{ID: *replyID, From: *replyFrom}
		if replyBody != nil {
			p.Body = *replyBody
		}
		if replyDeleted != nil {
			p.Deleted = *replyDeleted
		}
		m.ReplyTo = &p
	}
	m.Attachments = []proto.Attachment{}
	m.Reactions = []proto.Reaction{}
	return m, err
}

// loadMessages runs a message query and adds files, reactions, polls and places.
func (d *DB) loadMessages(ctx context.Context, sql string, args ...any) ([]proto.Message, error) {
	msgs, err := queryAll(ctx, d.pool, scanMessage, sql, args...)
	if err != nil {
		return nil, err
	}
	return msgs, d.Decorate(ctx, msgs)
}

const (
	MediaPhotos = "photos"
	MediaFiles  = "files"
	MediaVoice  = "voice"
	MediaLinks  = "links"
)

// MessageMeta: where a message lives and who wrote it, for permission checks.
type MessageMeta struct {
	ConversationID int64
	SenderID       int64
	SentAt         int64
	Deleted        bool
}

// InsertMessage stores a message and claims the given uploads for it. It
// returns nil (and stores nothing) unless every upload is the sender's own,
// unsent, and in this conversation. clientKey (may be nil) is the sending
// device's key; one already used by this sender is a unique violation.
func (d *DB) InsertMessage(ctx context.Context, conversationID int64, sender User, body string, replyTo *int64, attachments []int64, clientKey *string) (*proto.Message, error) {
	var id int64
	claimedAll := true
	err := pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		// The chat's fade setting at this moment decides when the message fades.
		if err := tx.QueryRow(ctx,
			`INSERT INTO messages (conversation_id, sender_id, body, reply_to, fade_at, client_key)
			 SELECT $1, $2, $3, $4, now() + make_interval(secs => c.fade_after_secs::DOUBLE PRECISION), $5
			 FROM conversations c WHERE c.id = $1
			 RETURNING id`, conversationID, sender.ID, body, replyTo, clientKey).Scan(&id); err != nil {
			return err
		}
		if len(attachments) > 0 {
			tag, err := tx.Exec(ctx,
				`UPDATE attachments SET message_id = $1
				 WHERE id = ANY($2) AND conversation_id = $3 AND uploader_id = $4
				   AND message_id IS NULL`, id, attachments, conversationID, sender.ID)
			if err != nil {
				return err
			}
			if int(tag.RowsAffected()) != len(attachments) {
				claimedAll = false
				return errRollback
			}
		}
		return nil
	})
	if !claimedAll {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return d.Message(ctx, id)
}

// errRollback ends a transaction without committing, on purpose.
var errRollback = rollbackError{}

type rollbackError struct{}

func (rollbackError) Error() string { return "rolled back" }

// MessageByClientKey: the message this sender already stored with this key.
func (d *DB) MessageByClientKey(ctx context.Context, senderID int64, clientKey string) (*proto.Message, error) {
	var id int64
	err := d.pool.QueryRow(ctx,
		"SELECT id FROM messages WHERE sender_id = $1 AND client_key = $2", senderID, clientKey).Scan(&id)
	if err == pgx.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return d.Message(ctx, id)
}

func (d *DB) Message(ctx context.Context, id int64) (*proto.Message, error) {
	msgs, err := d.loadMessages(ctx,
		"SELECT "+messageColumns+" FROM messages m "+messageJoins+" WHERE m.id = $1", id)
	if err != nil || len(msgs) == 0 {
		return nil, err
	}
	return &msgs[0], nil
}

func (d *DB) MessageMeta(ctx context.Context, id int64) (*MessageMeta, error) {
	var m MessageMeta
	err := d.pool.QueryRow(ctx,
		`SELECT conversation_id, sender_id,
		        (extract(epoch FROM sent_at) * 1000)::BIGINT,
		        deleted_at IS NOT NULL
		 FROM messages WHERE id = $1`, id).Scan(&m.ConversationID, &m.SenderID, &m.SentAt, &m.Deleted)
	return optional(m, err)
}

func (d *DB) EditMessage(ctx context.Context, id int64, body string) error {
	_, err := d.pool.Exec(ctx, "UPDATE messages SET body = $2, edited_at = now() WHERE id = $1", id, body)
	return err
}

// DeleteMessage erases the text, not just hides it; the message leaves the
// Kept shelf and the pins, and takes its reactions, mentions, poll and place with it.
func (d *DB) DeleteMessage(ctx context.Context, id int64) error {
	return pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx,
			`UPDATE messages SET body = '', deleted_at = now(), kept_at = NULL, kept_by = NULL,
			        pinned_at = NULL, pinned_by = NULL
			 WHERE id = $1`, id); err != nil {
			return err
		}
		for _, table := range []string{"message_reactions", "message_mentions", "polls", "message_locations"} {
			if _, err := tx.Exec(ctx, "DELETE FROM "+table+" WHERE message_id = $1", id); err != nil {
				return err
			}
		}
		return nil
	})
}

// SetPinned pins (by set) or unpins (by nil) a message.
func (d *DB) SetPinned(ctx context.Context, id int64, by *int64) error {
	_, err := d.pool.Exec(ctx,
		`UPDATE messages
		 SET pinned_at = CASE WHEN $2::BIGINT IS NULL THEN NULL ELSE now() END, pinned_by = $2
		 WHERE id = $1`, id, by)
	return err
}

func (d *DB) PinCount(ctx context.Context, conversationID int64) (int64, error) {
	var n int64
	err := d.pool.QueryRow(ctx,
		"SELECT count(*) FROM messages WHERE conversation_id = $1 AND pinned_at IS NOT NULL",
		conversationID).Scan(&n)
	return n, err
}

// SetMentions replaces who a message mentions.
func (d *DB) SetMentions(ctx context.Context, messageID int64, users []int64) error {
	return pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "DELETE FROM message_mentions WHERE message_id = $1", messageID); err != nil {
			return err
		}
		if len(users) == 0 {
			return nil
		}
		_, err := tx.Exec(ctx,
			`INSERT INTO message_mentions (message_id, user_id)
			 SELECT $1, unnest($2::BIGINT[]) ON CONFLICT DO NOTHING`, messageID, users)
		return err
	})
}

func (d *DB) IsGroup(ctx context.Context, conversationID int64) (bool, error) {
	var kind string
	err := d.pool.QueryRow(ctx, "SELECT kind FROM conversations WHERE id = $1", conversationID).Scan(&kind)
	if err == pgx.ErrNoRows {
		return false, nil
	}
	return kind == "group", err
}

// MemberNames: ids and names of a conversation's members.
func (d *DB) MemberNames(ctx context.Context, conversationID int64) ([]User, error) {
	return queryAll(ctx, d.pool, scanUser,
		`SELECT u.id, u.username FROM conversation_members cm JOIN users u ON u.id = cm.user_id
		 WHERE cm.conversation_id = $1`, conversationID)
}

func beforeOrMax(before *int64) int64 {
	if before == nil {
		return math.MaxInt64
	}
	return *before
}

// Media: messages carrying one kind of media, newest first, below before.
func (d *DB) Media(ctx context.Context, conversationID int64, kind string, before *int64, limit int) ([]proto.Message, error) {
	var filter string
	switch kind {
	case MediaPhotos:
		filter = "EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id AND a.has_thumb)"
	case MediaFiles:
		filter = `EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id
		          AND NOT a.has_thumb AND a.duration_ms IS NULL)`
	case MediaVoice:
		filter = `EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id
		          AND a.duration_ms IS NOT NULL)`
	default:
		filter = "m.body ~* 'https?://'"
	}
	return d.loadMessages(ctx,
		"SELECT "+messageColumns+" FROM messages m "+messageJoins+`
		 WHERE m.conversation_id = $1 AND m.id < $2 AND m.deleted_at IS NULL AND `+filter+`
		 ORDER BY m.id DESC
		 LIMIT $3`, conversationID, beforeOrMax(before), int64(limit))
}

// History: messages in a conversation with id below before, oldest first.
func (d *DB) History(ctx context.Context, conversationID int64, before *int64, limit int) ([]proto.Message, error) {
	msgs, err := queryAll(ctx, d.pool, scanMessage,
		"SELECT "+messageColumns+" FROM messages m "+messageJoins+`
		 WHERE m.conversation_id = $1 AND m.id < $2
		 ORDER BY m.id DESC
		 LIMIT $3`, conversationID, beforeOrMax(before), int64(limit))
	if err != nil {
		return nil, err
	}
	for i, j := 0, len(msgs)-1; i < j; i, j = i+1, j-1 {
		msgs[i], msgs[j] = msgs[j], msgs[i]
	}
	return msgs, d.Decorate(ctx, msgs)
}

// MarkRead moves the user's read mark forward to upTo (clamped to a real
// message). Returns the new mark if it moved.
func (d *DB) MarkRead(ctx context.Context, conversationID, userID, upTo int64) (*int64, error) {
	var id int64
	err := d.pool.QueryRow(ctx,
		`UPDATE conversation_members cm
		 SET last_read_id = target.id
		 FROM (SELECT MAX(id) AS id FROM messages
		       WHERE conversation_id = $1 AND id <= $3) AS target
		 WHERE cm.conversation_id = $1 AND cm.user_id = $2
		   AND target.id IS NOT NULL AND cm.last_read_id < target.id
		 RETURNING cm.last_read_id`, conversationID, userID, upTo).Scan(&id)
	return optional(id, err)
}

// ---------- what goes on loaded messages ----------

// Decorate adds files, reactions, polls and places to loaded messages.
func (d *DB) Decorate(ctx context.Context, msgs []proto.Message) error {
	if err := d.fillAttachments(ctx, msgs); err != nil {
		return err
	}
	if err := d.fillReactions(ctx, msgs); err != nil {
		return err
	}
	if err := d.fillPolls(ctx, msgs); err != nil {
		return err
	}
	return d.fillLocations(ctx, msgs)
}

// liveIDs: ids of the messages that are not deleted.
func liveIDs(msgs []proto.Message) []int64 {
	ids := []int64{}
	for _, m := range msgs {
		if !m.Deleted {
			ids = append(ids, m.ID)
		}
	}
	return ids
}

func (d *DB) fillReactions(ctx context.Context, msgs []proto.Message) error {
	ids := liveIDs(msgs)
	if len(ids) == 0 {
		return nil
	}
	type row struct {
		message  int64
		emoji    string
		username string
	}
	rows, err := queryAll(ctx, d.pool, func(r pgx.Rows) (row, error) {
		var x row
		err := r.Scan(&x.message, &x.emoji, &x.username)
		return x, err
	}, `SELECT r.message_id, r.emoji, u.username
	    FROM message_reactions r JOIN users u ON u.id = r.user_id
	    WHERE r.message_id = ANY($1)
	    ORDER BY r.created_at, u.username`, ids)
	if err != nil {
		return err
	}
	byMessage := map[int64][]proto.Reaction{}
	for _, x := range rows {
		list := byMessage[x.message]
		found := false
		for i := range list {
			if list[i].Emoji == x.emoji {
				list[i].Users = append(list[i].Users, x.username)
				found = true
				break
			}
		}
		if !found {
			list = append(list, proto.Reaction{Emoji: x.emoji, Users: []string{x.username}})
		}
		byMessage[x.message] = list
	}
	for i := range msgs {
		if r, ok := byMessage[msgs[i].ID]; ok {
			msgs[i].Reactions = r
		} else {
			msgs[i].Reactions = []proto.Reaction{}
		}
	}
	return nil
}

func (d *DB) ReactionOf(ctx context.Context, messageID, userID int64) (*string, error) {
	var e string
	err := d.pool.QueryRow(ctx,
		"SELECT emoji FROM message_reactions WHERE message_id = $1 AND user_id = $2", messageID, userID).Scan(&e)
	return optional(e, err)
}

// SetReaction sets (or replaces) the user's one reaction on a message.
func (d *DB) SetReaction(ctx context.Context, messageID, userID int64, emoji string) error {
	_, err := d.pool.Exec(ctx,
		`INSERT INTO message_reactions (message_id, user_id, emoji) VALUES ($1, $2, $3)
		 ON CONFLICT (message_id, user_id) DO UPDATE SET emoji = EXCLUDED.emoji, created_at = now()`,
		messageID, userID, emoji)
	return err
}

func (d *DB) RemoveReaction(ctx context.Context, messageID, userID int64) error {
	_, err := d.pool.Exec(ctx, "DELETE FROM message_reactions WHERE message_id = $1 AND user_id = $2", messageID, userID)
	return err
}

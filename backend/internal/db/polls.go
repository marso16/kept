package db

import (
	"context"

	"github.com/jackc/pgx/v5"

	"kept/internal/proto"
)

// Polls and shared lists. Each is carried by a message; its items are poll
// options or list entries.

// PollMeta is what permission checks and voting need to know about a poll.
type PollMeta struct {
	ID             int64
	MessageID      int64
	ConversationID int64
	// Who sent the message carrying it.
	CreatorID int64
	Kind      string // proto.PollKindPoll or proto.PollKindList
	Multiple  bool
	Closed    bool
	Items     int64
}

const pollMeta = `
    SELECT p.id, p.message_id, m.conversation_id, m.sender_id, p.kind, p.multiple,
           p.closed_at IS NOT NULL,
           (SELECT count(*) FROM poll_items i WHERE i.poll_id = p.id)
    FROM polls p JOIN messages m ON m.id = p.message_id`

func pollKind(s string) string {
	if s == "list" {
		return proto.PollKindList
	}
	return proto.PollKindPoll
}

func (d *DB) fillPolls(ctx context.Context, msgs []proto.Message) error {
	ids := liveIDs(msgs)
	if len(ids) == 0 {
		return nil
	}
	type pollRow struct {
		message int64
		p       proto.Poll
	}
	polls, err := queryAll(ctx, d.pool, func(r pgx.Rows) (pollRow, error) {
		var x pollRow
		var kind string
		err := r.Scan(&x.p.ID, &x.message, &kind, &x.p.Multiple, &x.p.Closed)
		x.p.Kind = pollKind(kind)
		return x, err
	}, `SELECT id, message_id, kind, multiple, closed_at IS NOT NULL FROM polls
	    WHERE message_id = ANY($1)`, ids)
	if err != nil || len(polls) == 0 {
		return err
	}
	pollIDs := make([]int64, 0, len(polls))
	for _, p := range polls {
		pollIDs = append(pollIDs, p.p.ID)
	}
	type itemRow struct {
		poll int64
		it   proto.PollItem
	}
	items, err := queryAll(ctx, d.pool, func(r pgx.Rows) (itemRow, error) {
		var x itemRow
		err := r.Scan(&x.poll, &x.it.ID, &x.it.Text, &x.it.AddedBy, &x.it.DoneBy)
		return x, err
	}, `SELECT i.poll_id, i.id, i.text, a.username, d.username
	    FROM poll_items i
	    LEFT JOIN users a ON a.id = i.added_by
	    LEFT JOIN users d ON d.id = i.done_by
	    WHERE i.poll_id = ANY($1)
	    ORDER BY i.id`, pollIDs)
	if err != nil {
		return err
	}
	type voteRow struct {
		item int64
		user string
	}
	votes, err := queryAll(ctx, d.pool, func(r pgx.Rows) (voteRow, error) {
		var x voteRow
		err := r.Scan(&x.item, &x.user)
		return x, err
	}, `SELECT v.item_id, u.username FROM poll_votes v
	    JOIN users u ON u.id = v.user_id
	    JOIN poll_items i ON i.id = v.item_id
	    WHERE i.poll_id = ANY($1)
	    ORDER BY v.created_at, u.username`, pollIDs)
	if err != nil {
		return err
	}
	votesByItem := map[int64][]string{}
	for _, v := range votes {
		votesByItem[v.item] = append(votesByItem[v.item], v.user)
	}
	itemsByPoll := map[int64][]proto.PollItem{}
	for _, x := range items {
		x.it.Votes = votesByItem[x.it.ID]
		if x.it.Votes == nil {
			x.it.Votes = []string{}
		}
		itemsByPoll[x.poll] = append(itemsByPoll[x.poll], x.it)
	}
	byMessage := map[int64]*proto.Poll{}
	for _, x := range polls {
		p := x.p
		p.Items = itemsByPoll[p.ID]
		if p.Items == nil {
			p.Items = []proto.PollItem{}
		}
		byMessage[x.message] = &p
	}
	for i := range msgs {
		msgs[i].Poll = byMessage[msgs[i].ID]
	}
	return nil
}

// InsertPollMessage sends a message carrying a new poll or list, in one transaction.
func (d *DB) InsertPollMessage(ctx context.Context, conversationID int64, sender User, question, kind string, multiple bool, items []string) (proto.Message, error) {
	var id int64
	err := pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx,
			`INSERT INTO messages (conversation_id, sender_id, body, fade_at)
			 SELECT $1, $2, $3, now() + make_interval(secs => c.fade_after_secs::DOUBLE PRECISION)
			 FROM conversations c WHERE c.id = $1
			 RETURNING id`, conversationID, sender.ID, question).Scan(&id); err != nil {
			return err
		}
		var pollID int64
		if err := tx.QueryRow(ctx,
			"INSERT INTO polls (message_id, kind, multiple) VALUES ($1, $2, $3) RETURNING id",
			id, kind, multiple).Scan(&pollID); err != nil {
			return err
		}
		// One by one keeps the order they were given in (ids rise).
		for _, text := range items {
			if _, err := tx.Exec(ctx,
				"INSERT INTO poll_items (poll_id, text, added_by) VALUES ($1, $2, $3)",
				pollID, text, sender.ID); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return proto.Message{}, err
	}
	m, err := d.Message(ctx, id)
	if err != nil {
		return proto.Message{}, err
	}
	return *m, nil
}

func scanPollMeta(r pgx.Row) (PollMeta, error) {
	var p PollMeta
	var kind string
	err := r.Scan(&p.ID, &p.MessageID, &p.ConversationID, &p.CreatorID, &kind, &p.Multiple, &p.Closed, &p.Items)
	p.Kind = pollKind(kind)
	return p, err
}

func (d *DB) PollMeta(ctx context.Context, pollID int64) (*PollMeta, error) {
	return optional(scanPollMeta(d.pool.QueryRow(ctx, pollMeta+" WHERE p.id = $1", pollID)))
}

// PollOfItem: the poll an item belongs to, and who added the item.
func (d *DB) PollOfItem(ctx context.Context, itemID int64) (*PollMeta, *int64, error) {
	var pollID int64
	var addedBy *int64
	err := d.pool.QueryRow(ctx, "SELECT poll_id, added_by FROM poll_items WHERE id = $1", itemID).Scan(&pollID, &addedBy)
	if err == pgx.ErrNoRows {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	meta, err := d.PollMeta(ctx, pollID)
	return meta, addedBy, err
}

// SetVotes replaces the user's votes in a poll. The items must belong to it.
func (d *DB) SetVotes(ctx context.Context, pollID, userID int64, items []int64) (bool, error) {
	ok := false
	err := pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		var valid int64
		if err := tx.QueryRow(ctx,
			"SELECT count(*) FROM poll_items WHERE poll_id = $1 AND id = ANY($2)", pollID, items).Scan(&valid); err != nil {
			return err
		}
		if int(valid) != len(items) {
			return errRollback
		}
		if _, err := tx.Exec(ctx,
			`DELETE FROM poll_votes v USING poll_items i
			 WHERE v.item_id = i.id AND i.poll_id = $1 AND v.user_id = $2`, pollID, userID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx,
			"INSERT INTO poll_votes (item_id, user_id) SELECT unnest($1::BIGINT[]), $2", items, userID); err != nil {
			return err
		}
		ok = true
		return nil
	})
	if err == errRollback {
		return false, nil
	}
	return ok, err
}

func (d *DB) AddPollItem(ctx context.Context, pollID, userID int64, text string) error {
	_, err := d.pool.Exec(ctx, "INSERT INTO poll_items (poll_id, text, added_by) VALUES ($1, $2, $3)", pollID, text, userID)
	return err
}

// SetItemDone ticks a list item off (by set) or back on (nil).
func (d *DB) SetItemDone(ctx context.Context, itemID int64, by *int64) error {
	_, err := d.pool.Exec(ctx,
		`UPDATE poll_items
		 SET done_by = $2, done_at = CASE WHEN $2::BIGINT IS NULL THEN NULL ELSE now() END
		 WHERE id = $1`, itemID, by)
	return err
}

func (d *DB) RemovePollItem(ctx context.Context, itemID int64) error {
	_, err := d.pool.Exec(ctx, "DELETE FROM poll_items WHERE id = $1", itemID)
	return err
}

func (d *DB) ClosePoll(ctx context.Context, pollID int64) error {
	_, err := d.pool.Exec(ctx, "UPDATE polls SET closed_at = now() WHERE id = $1 AND closed_at IS NULL", pollID)
	return err
}

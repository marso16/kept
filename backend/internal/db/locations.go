package db

import (
	"context"

	"github.com/jackc/pgx/v5"

	"kept/internal/proto"
)

// Places carried by messages. Where it is travels sealed in the message body;
// the server knows only whether it is live, and since when.

func (d *DB) fillLocations(ctx context.Context, msgs []proto.Message) error {
	ids := liveIDs(msgs)
	if len(ids) == 0 {
		return nil
	}
	type row struct {
		message int64
		loc     proto.Location
	}
	rows, err := queryAll(ctx, d.pool, func(r pgx.Rows) (row, error) {
		var x row
		err := r.Scan(&x.message, &x.loc.LiveUntil, &x.loc.UpdatedAt)
		return x, err
	}, `SELECT message_id,
	           (extract(epoch FROM live_until) * 1000)::BIGINT,
	           (extract(epoch FROM updated_at) * 1000)::BIGINT
	    FROM message_locations WHERE message_id = ANY($1)`, ids)
	if err != nil {
		return err
	}
	byMessage := map[int64]*proto.Location{}
	for _, x := range rows {
		l := x.loc
		byMessage[x.message] = &l
	}
	for i := range msgs {
		msgs[i].Location = byMessage[msgs[i].ID]
	}
	return nil
}

// InsertLocationMessage stores a message carrying a place (sealed in body);
// liveMinutes (may be nil) makes it live.
func (d *DB) InsertLocationMessage(ctx context.Context, conversationID int64, sender User, body string, liveMinutes *uint32) (*proto.Message, error) {
	var id int64
	err := pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx,
			`INSERT INTO messages (conversation_id, sender_id, body, fade_at)
			 SELECT $1, $2, $3, now() + make_interval(secs => c.fade_after_secs::DOUBLE PRECISION)
			 FROM conversations c WHERE c.id = $1
			 RETURNING id`, conversationID, sender.ID, body).Scan(&id); err != nil {
			return err
		}
		var minutes *int32
		if liveMinutes != nil {
			m := int32(*liveMinutes)
			minutes = &m
		}
		_, err := tx.Exec(ctx,
			`INSERT INTO message_locations (message_id, live_until)
			 VALUES ($1, now() + make_interval(mins => $2))`, id, minutes)
		return err
	})
	if err != nil {
		return nil, err
	}
	return d.Message(ctx, id)
}

// MoveLocation moves a live location (a new sealed body); false unless it is still live.
func (d *DB) MoveLocation(ctx context.Context, messageID int64, body string) (bool, error) {
	live := false
	err := pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx,
			`UPDATE message_locations SET updated_at = now()
			 WHERE message_id = $1 AND live_until > now()`, messageID)
		if err != nil {
			return err
		}
		live = tag.RowsAffected() == 1
		if !live {
			return nil
		}
		_, err = tx.Exec(ctx, "UPDATE messages SET body = $2 WHERE id = $1", messageID, body)
		return err
	})
	return live, err
}

// StopLocation ends live sharing now; false if it was not live.
func (d *DB) StopLocation(ctx context.Context, messageID int64) (bool, error) {
	tag, err := d.pool.Exec(ctx,
		`UPDATE message_locations SET live_until = now()
		 WHERE message_id = $1 AND live_until > now()`, messageID)
	return tag.RowsAffected() == 1, err
}

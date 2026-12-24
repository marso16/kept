package db

import (
	"context"
	"sort"

	"github.com/jackc/pgx/v5"

	"kept/internal/proto"
)

// Membership: your membership in a conversation.
type Membership struct {
	Kind string // proto.KindDirect or proto.KindGroup
	Role string // proto.RoleOwner or proto.RoleMember
}

func kindOf(s string) string {
	if s == "group" {
		return proto.KindGroup
	}
	return proto.KindDirect
}

func roleOf(s string) string {
	if s == "owner" {
		return proto.RoleOwner
	}
	return proto.RoleMember
}

// DirectConversation: the one direct conversation between two people,
// created on first use.
func (d *DB) DirectConversation(ctx context.Context, a, b int64) (int64, error) {
	var id int64
	err := pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx,
			`INSERT INTO conversations (kind, direct_low, direct_high)
			 VALUES ('direct', LEAST($1::BIGINT, $2::BIGINT), GREATEST($1::BIGINT, $2::BIGINT))
			 ON CONFLICT (direct_low, direct_high) DO UPDATE SET kind = 'direct'
			 RETURNING id`, a, b).Scan(&id); err != nil {
			return err
		}
		_, err := tx.Exec(ctx,
			`INSERT INTO conversation_members (conversation_id, user_id)
			 VALUES ($1, $2), ($1, $3) ON CONFLICT DO NOTHING`, id, a, b)
		return err
	})
	return id, err
}

func (d *DB) CreateGroup(ctx context.Context, owner int64, title string, members []int64) (int64, error) {
	var id int64
	err := pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx,
			"INSERT INTO conversations (kind, title) VALUES ('group', $1) RETURNING id", title).Scan(&id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx,
			"INSERT INTO conversation_members (conversation_id, user_id, role) VALUES ($1, $2, 'owner')",
			id, owner); err != nil {
			return err
		}
		if members == nil {
			members = []int64{}
		}
		_, err := tx.Exec(ctx,
			`INSERT INTO conversation_members (conversation_id, user_id)
			 SELECT $1, unnest($2::BIGINT[]) ON CONFLICT DO NOTHING`, id, members)
		return err
	})
	return id, err
}

func (d *DB) Membership(ctx context.Context, conversationID, userID int64) (*Membership, error) {
	var kind, role string
	err := d.pool.QueryRow(ctx,
		`SELECT c.kind, cm.role FROM conversation_members cm
		 JOIN conversations c ON c.id = cm.conversation_id
		 WHERE cm.conversation_id = $1 AND cm.user_id = $2`, conversationID, userID).Scan(&kind, &role)
	return optional(Membership{Kind: kindOf(kind), Role: roleOf(role)}, err)
}

func (d *DB) MemberIDs(ctx context.Context, conversationID int64) ([]int64, error) {
	return queryAll(ctx, d.pool, scanInt64,
		"SELECT user_id FROM conversation_members WHERE conversation_id = $1", conversationID)
}

func (d *DB) AddMember(ctx context.Context, conversationID, userID int64) (bool, error) {
	tag, err := d.pool.Exec(ctx,
		`INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)
		 ON CONFLICT DO NOTHING`, conversationID, userID)
	return tag.RowsAffected() == 1, err
}

// RemoveMember removes a member. If the owner leaves, the longest-standing
// member takes over; if nobody is left, the conversation is deleted.
func (d *DB) RemoveMember(ctx context.Context, conversationID, userID int64) (bool, error) {
	removed := false
	err := pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		var role string
		err := tx.QueryRow(ctx,
			`DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2
			 RETURNING role`, conversationID, userID).Scan(&role)
		if err == pgx.ErrNoRows {
			return nil
		}
		if err != nil {
			return err
		}
		removed = true
		var left int64
		if err := tx.QueryRow(ctx,
			"SELECT count(*) FROM conversation_members WHERE conversation_id = $1", conversationID).Scan(&left); err != nil {
			return err
		}
		if left == 0 {
			_, err = tx.Exec(ctx, "DELETE FROM conversations WHERE id = $1", conversationID)
		} else if role == "owner" {
			_, err = tx.Exec(ctx,
				`UPDATE conversation_members SET role = 'owner'
				 WHERE conversation_id = $1 AND user_id = (
				     SELECT user_id FROM conversation_members WHERE conversation_id = $1
				     ORDER BY joined_at, user_id LIMIT 1)`, conversationID)
		}
		return err
	})
	return removed, err
}

func (d *DB) RenameGroup(ctx context.Context, conversationID int64, title string) error {
	_, err := d.pool.Exec(ctx, "UPDATE conversations SET title = $2 WHERE id = $1 AND kind = 'group'", conversationID, title)
	return err
}

// DirectBetween: the direct chat between two people, if there is one.
func (d *DB) DirectBetween(ctx context.Context, a, b int64) (*int64, error) {
	var id int64
	err := d.pool.QueryRow(ctx,
		`SELECT id FROM conversations
		 WHERE kind = 'direct' AND direct_low = LEAST($1::BIGINT, $2::BIGINT)
		   AND direct_high = GREATEST($1::BIGINT, $2::BIGINT)`, a, b).Scan(&id)
	return optional(id, err)
}

// DeleteConversation deletes a conversation and everything in it.
func (d *DB) DeleteConversation(ctx context.Context, id int64) error {
	_, err := d.pool.Exec(ctx, "DELETE FROM conversations WHERE id = $1", id)
	return err
}

// ChatsWithoutContact: direct chats whose two people are no longer contacts.
func (d *DB) ChatsWithoutContact(ctx context.Context) ([]int64, error) {
	return queryAll(ctx, d.pool, scanInt64,
		`SELECT c.id FROM conversations c
		 WHERE c.kind = 'direct' AND NOT EXISTS (
		     SELECT 1 FROM contacts k
		     WHERE LEAST(k.requester_id, k.addressee_id) = c.direct_low
		       AND GREATEST(k.requester_id, k.addressee_id) = c.direct_high
		       AND k.status = 'accepted')`)
}

// SetChatColor sets the user's own colour for a chat (nil: automatic).
func (d *DB) SetChatColor(ctx context.Context, conversationID, userID int64, color *string) error {
	_, err := d.pool.Exec(ctx,
		"UPDATE conversation_members SET color = $3 WHERE conversation_id = $1 AND user_id = $2",
		conversationID, userID, color)
	return err
}

// Conversations: the user's conversations (or just only), newest activity
// first, each with members, last message and unread count.
func (d *DB) Conversations(ctx context.Context, user User, only *int64) ([]proto.Conversation, error) {
	type summary struct {
		c      proto.Conversation
		lastID *int64
	}
	rows, err := queryAll(ctx, d.pool, func(r pgx.Rows) (summary, error) {
		var s summary
		var kind string
		err := r.Scan(&s.c.ID, &kind, &s.c.Title, &s.c.FadeAfterSecs, &s.c.FadeSetBy, &s.c.Color,
			&s.c.Description, &s.c.Avatar, &s.c.CreatedAt, &s.lastID, &s.c.Unread, &s.c.UnreadMentions)
		s.c.Kind = kindOf(kind)
		return s, err
	}, `SELECT c.id, c.kind, c.title, c.fade_after_secs, fb.username, me.color,
	           c.description,
	           (extract(epoch FROM c.avatar_at) * 1000)::BIGINT,
	           (extract(epoch FROM c.created_at) * 1000)::BIGINT,
	           (SELECT MAX(id) FROM messages WHERE conversation_id = c.id),
	           (SELECT count(*) FROM messages x
	            WHERE x.conversation_id = c.id AND x.sender_id <> $1
	              AND x.deleted_at IS NULL AND x.id > me.last_read_id),
	           (SELECT count(*) FROM message_mentions mm JOIN messages x ON x.id = mm.message_id
	            WHERE mm.user_id = $1 AND x.conversation_id = c.id
	              AND x.deleted_at IS NULL AND x.id > me.last_read_id)
	    FROM conversation_members me
	    JOIN conversations c ON c.id = me.conversation_id
	    LEFT JOIN users fb ON fb.id = c.fade_set_by
	    WHERE me.user_id = $1 AND ($2::BIGINT IS NULL OR c.id = $2)`, user.ID, only)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return []proto.Conversation{}, nil
	}
	ids := make([]int64, 0, len(rows))
	lastIDs := []int64{}
	for _, r := range rows {
		ids = append(ids, r.c.ID)
		if r.lastID != nil {
			lastIDs = append(lastIDs, *r.lastID)
		}
	}

	type memberRow struct {
		conversation  int64
		m             proto.Member
		showsReceipts bool
	}
	memberRows, err := queryAll(ctx, d.pool, func(r pgx.Rows) (memberRow, error) {
		var x memberRow
		var role string
		err := r.Scan(&x.conversation, &x.m.Username, &role, &x.m.LastReadID, &x.showsReceipts, &x.m.Avatar, &x.m.About)
		x.m.Role = roleOf(role)
		return x, err
	}, `SELECT cm.conversation_id, u.username, cm.role, cm.last_read_id,
	           u.show_read_receipts,
	           (extract(epoch FROM u.avatar_at) * 1000)::BIGINT, u.about
	    FROM conversation_members cm JOIN users u ON u.id = cm.user_id
	    WHERE cm.conversation_id = ANY($1)
	    ORDER BY cm.joined_at, lower(u.username)`, ids)
	if err != nil {
		return nil, err
	}
	// Others' read positions are only shown when both share read receipts.
	viewerShares, err := d.ReadReceipts(ctx, user.ID)
	if err != nil {
		return nil, err
	}
	members := map[int64][]proto.Member{}
	for _, x := range memberRows {
		isViewer := x.m.Username == user.Username
		shares := isViewer || (viewerShares && x.showsReceipts)
		if !shares {
			x.m.LastReadID = 0
		}
		x.m.SharesReceipts = shares
		members[x.conversation] = append(members[x.conversation], x.m)
	}

	type pinRow struct {
		conversation int64
		p            proto.ReplyPreview
	}
	pinRows, err := queryAll(ctx, d.pool, func(r pgx.Rows) (pinRow, error) {
		var x pinRow
		err := r.Scan(&x.conversation, &x.p.ID, &x.p.From, &x.p.Body)
		return x, err
	}, `SELECT m.conversation_id, m.id, s.username, left(m.body, 160)
	    FROM messages m JOIN users s ON s.id = m.sender_id
	    WHERE m.conversation_id = ANY($1) AND m.pinned_at IS NOT NULL
	    ORDER BY m.pinned_at DESC`, ids)
	if err != nil {
		return nil, err
	}
	pins := map[int64][]proto.ReplyPreview{}
	for _, x := range pinRows {
		pins[x.conversation] = append(pins[x.conversation], x.p)
	}

	lastMessages, err := d.loadMessages(ctx,
		"SELECT "+messageColumns+" FROM messages m "+messageJoins+" WHERE m.id = ANY($1)", lastIDs)
	if err != nil {
		return nil, err
	}
	last := map[int64]proto.Message{}
	for _, m := range lastMessages {
		last[m.ID] = m
	}

	list := make([]proto.Conversation, 0, len(rows))
	for _, r := range rows {
		c := r.c
		c.Members = members[c.ID]
		if c.Members == nil {
			c.Members = []proto.Member{}
		}
		c.Pinned = pins[c.ID]
		if c.Pinned == nil {
			c.Pinned = []proto.ReplyPreview{}
		}
		if r.lastID != nil {
			if m, ok := last[*r.lastID]; ok {
				c.LastMessage = &m
			}
		}
		list = append(list, c)
	}
	activity := func(c proto.Conversation) int64 {
		if c.LastMessage != nil {
			return c.LastMessage.SentAt
		}
		return c.CreatedAt
	}
	sort.SliceStable(list, func(i, j int) bool { return activity(list[i]) > activity(list[j]) })
	return list, nil
}

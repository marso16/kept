package db

import (
	"context"

	"github.com/jackc/pgx/v5"

	"kept/internal/proto"
)

const pair = `LEAST(requester_id, addressee_id) = LEAST($1::BIGINT, $2::BIGINT)
    AND GREATEST(requester_id, addressee_id) = GREATEST($1::BIGINT, $2::BIGINT)`

// statusAllowed: neither me nor o turned status off for the other one.
const statusAllowed = `NOT EXISTS (
    SELECT 1 FROM boundaries b
    WHERE NOT b.allow_status
      AND ((b.user_id = me.id AND b.contact_id = o.id)
        OR (b.user_id = o.id AND b.contact_id = me.id)))`

type ContactRow struct {
	RequesterID int64
	AddresseeID int64
	Status      string
	BlockedBy   *int64
}

func (d *DB) ContactBetween(ctx context.Context, a, b int64) (*ContactRow, error) {
	var r ContactRow
	err := d.pool.QueryRow(ctx,
		"SELECT requester_id, addressee_id, status, blocked_by FROM contacts WHERE "+pair, a, b).
		Scan(&r.RequesterID, &r.AddresseeID, &r.Status, &r.BlockedBy)
	return optional(r, err)
}

func (d *DB) AreContacts(ctx context.Context, a, b int64) (bool, error) {
	row, err := d.ContactBetween(ctx, a, b)
	return row != nil && row.Status == "accepted", err
}

// PutContact creates or replaces the pair's row: requester asks addressee with status.
func (d *DB) PutContact(ctx context.Context, requester, addressee int64, status string, blockedBy *int64) error {
	return d.upsertContact(ctx, requester, addressee, status, blockedBy, nil)
}

// PutRequest: a new pending request from requester, with an optional note.
func (d *DB) PutRequest(ctx context.Context, requester, addressee int64, note *string) error {
	return d.upsertContact(ctx, requester, addressee, "pending", nil, note)
}

func (d *DB) upsertContact(ctx context.Context, requester, addressee int64, status string, blockedBy *int64, note *string) error {
	_, err := d.pool.Exec(ctx,
		`INSERT INTO contacts (requester_id, addressee_id, status, blocked_by, note)
		 VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT (LEAST(requester_id, addressee_id), GREATEST(requester_id, addressee_id))
		 DO UPDATE SET requester_id = $1, addressee_id = $2, status = $3,
		               blocked_by = $4, note = $5, updated_at = now()`,
		requester, addressee, status, blockedBy, note)
	return err
}

// SetContactStatus changes the status, keeping who asked whom.
func (d *DB) SetContactStatus(ctx context.Context, a, b int64, status string) error {
	_, err := d.pool.Exec(ctx,
		`UPDATE contacts SET status = $3, blocked_by = NULL, note = NULL, updated_at = now()
		 WHERE `+pair, a, b, status)
	return err
}

// PresenceAudience: accepted contacts who should hear when the user comes or
// goes, only when both share presence and neither turned it off for the other.
func (d *DB) PresenceAudience(ctx context.Context, userID int64) ([]int64, error) {
	return queryAll(ctx, d.pool, scanInt64,
		`SELECT o.id
		 FROM contacts c
		 JOIN users me ON me.id = $1
		 JOIN users o ON o.id = CASE WHEN c.requester_id = $1
		                             THEN c.addressee_id ELSE c.requester_id END
		 WHERE (c.requester_id = $1 OR c.addressee_id = $1)
		   AND c.status = 'accepted' AND me.show_presence AND o.show_presence
		   AND `+statusAllowed, userID)
}

func (d *DB) ContactIDs(ctx context.Context, userID int64) ([]int64, error) {
	return queryAll(ctx, d.pool, scanInt64,
		`SELECT CASE WHEN requester_id = $1 THEN addressee_id ELSE requester_id END
		 FROM contacts
		 WHERE (requester_id = $1 OR addressee_id = $1) AND status = 'accepted'`, userID)
}

func (d *DB) DeleteContact(ctx context.Context, a, b int64) error {
	_, err := d.pool.Exec(ctx, "DELETE FROM contacts WHERE "+pair, a, b)
	return err
}

// ContactList is everything the user should see. Rows that would reveal
// someone else's private choice (that they declined or blocked this user)
// are hidden or shown as still pending. Accepted contacts carry presence
// when both sides share it; isOnline answers from the live connections.
func (d *DB) ContactList(ctx context.Context, userID int64, isOnline func(int64) bool) (proto.ContactList, error) {
	type row struct {
		requester      int64
		status         string
		blockedBy      *int64
		note           *string
		since          int64
		otherID        int64
		username       string
		sharesPresence bool
		lastSeen       *int64
		allowGroups    bool
		allowStatus    bool
		avatar         *int64
		about          *string
	}
	rows, err := queryAll(ctx, d.pool, func(r pgx.Rows) (row, error) {
		var x row
		err := r.Scan(&x.requester, &x.status, &x.blockedBy, &x.note, &x.since, &x.otherID, &x.username,
			&x.sharesPresence, &x.lastSeen, &x.allowGroups, &x.allowStatus, &x.avatar, &x.about)
		return x, err
	}, `SELECT c.requester_id, c.status, c.blocked_by, c.note,
	           (extract(epoch FROM c.updated_at) * 1000)::BIGINT,
	           o.id, o.username,
	           (o.show_presence AND me.show_presence AND `+statusAllowed+`),
	           (extract(epoch FROM o.last_seen_at) * 1000)::BIGINT,
	           COALESCE(b.allow_groups, TRUE),
	           COALESCE(b.allow_status, TRUE),
	           (extract(epoch FROM o.avatar_at) * 1000)::BIGINT, o.about
	    FROM contacts c
	    JOIN users me ON me.id = $1
	    JOIN users o ON o.id = CASE WHEN c.requester_id = $1
	                                THEN c.addressee_id ELSE c.requester_id END
	    LEFT JOIN boundaries b ON b.user_id = me.id AND b.contact_id = o.id
	    WHERE c.requester_id = $1 OR c.addressee_id = $1
	    ORDER BY lower(o.username)`, userID)
	list := proto.ContactList{
		Contacts: []proto.ContactEntry{}, Incoming: []proto.ContactEntry{},
		Outgoing: []proto.ContactEntry{}, Blocked: []proto.ContactEntry{},
	}
	if err != nil {
		return list, err
	}
	for _, x := range rows {
		e := proto.ContactEntry{Username: x.username, Since: x.since}
		asked := x.requester == userID
		switch {
		case x.status == "accepted":
			if x.sharesPresence {
				online := isOnline(x.otherID)
				p := proto.Presence{Online: online}
				if !online {
					p.LastSeen = x.lastSeen
				}
				e.Presence = &p
			}
			e.Boundaries = &proto.Boundaries{Groups: x.allowGroups, Status: x.allowStatus}
			e.Avatar, e.About = x.avatar, x.about
			list.Contacts = append(list.Contacts, e)
		// Your own note on a request you sent, and theirs on one you received.
		case (x.status == "pending" || x.status == "declined") && asked:
			e.Note = x.note
			list.Outgoing = append(list.Outgoing, e)
		case x.status == "pending":
			e.Note = x.note
			// They asked you, so you may see who is asking.
			e.Avatar, e.About = x.avatar, x.about
			list.Incoming = append(list.Incoming, e)
		case x.status == "blocked" && x.blockedBy != nil && *x.blockedBy == userID:
			list.Blocked = append(list.Blocked, e)
		}
	}
	return list, nil
}

// ---------- invite links ----------

const inviteColumns = `code, uses, max_uses,
    (extract(epoch FROM expires_at) * 1000)::BIGINT,
    (extract(epoch FROM created_at) * 1000)::BIGINT`

// usable: not expired and not used up.
const usable = "(expires_at IS NULL OR expires_at > now()) AND (max_uses IS NULL OR uses < max_uses)"

func scanInvite(r pgx.Rows) (proto.InviteLink, error) {
	var l proto.InviteLink
	err := r.Scan(&l.Code, &l.Uses, &l.MaxUses, &l.ExpiresAt, &l.CreatedAt)
	return l, err
}

func (d *DB) CreateInvite(ctx context.Context, ownerID int64, code string, maxUses *int32, expiresInHours *int64) (proto.InviteLink, error) {
	var hours *int32
	if expiresInHours != nil {
		h := int32(*expiresInHours)
		hours = &h
	}
	rows, err := queryAll(ctx, d.pool, scanInvite,
		`INSERT INTO invites (owner_id, code, max_uses, expires_at)
		 VALUES ($1, $2, $3, now() + make_interval(hours => $4::INT))
		 RETURNING `+inviteColumns, ownerID, code, maxUses, hours)
	if err != nil {
		return proto.InviteLink{}, err
	}
	return rows[0], nil
}

// ActiveInvites: the owner's links that still work, newest first.
func (d *DB) ActiveInvites(ctx context.Context, ownerID int64) ([]proto.InviteLink, error) {
	return queryAll(ctx, d.pool, scanInvite,
		"SELECT "+inviteColumns+" FROM invites WHERE owner_id = $1 AND "+usable+" ORDER BY created_at DESC", ownerID)
}

// RevokeInvite: true when a link was removed.
func (d *DB) RevokeInvite(ctx context.Context, ownerID int64, code string) (bool, error) {
	tag, err := d.pool.Exec(ctx, "DELETE FROM invites WHERE owner_id = $1 AND code = $2", ownerID, code)
	return tag.RowsAffected() > 0, err
}

// ExtraInviteOwner: owner of a usable extra link, without using it up.
func (d *DB) ExtraInviteOwner(ctx context.Context, code string) (*User, error) {
	return d.userQuery(ctx,
		`SELECT u.id, u.username FROM invites i JOIN users u ON u.id = i.owner_id
		 WHERE i.code = $1 AND `+usable, code)
}

// UseInvite counts one use of an extra link. False when it ran out or
// expired meanwhile (or it is not an extra link, such as the permanent one).
func (d *DB) UseInvite(ctx context.Context, code string) (bool, error) {
	tag, err := d.pool.Exec(ctx, "UPDATE invites SET uses = uses + 1 WHERE code = $1 AND "+usable, code)
	return tag.RowsAffected() > 0, err
}

// DeleteDeadInvites: links that can no longer be used are kept a week so
// their owner is not surprised, then deleted.
func (d *DB) DeleteDeadInvites(ctx context.Context) (int64, error) {
	tag, err := d.pool.Exec(ctx,
		`DELETE FROM invites
		 WHERE (expires_at IS NOT NULL AND expires_at < now() - interval '7 days')
		    OR (max_uses IS NOT NULL AND uses >= max_uses
		        AND created_at < now() - interval '7 days')`)
	return tag.RowsAffected(), err
}

// ---------- boundaries ----------

func (d *DB) Boundaries(ctx context.Context, userID, contactID int64) (proto.Boundaries, error) {
	b := proto.DefaultBoundaries()
	err := d.pool.QueryRow(ctx,
		`SELECT allow_groups, allow_status FROM boundaries
		 WHERE user_id = $1 AND contact_id = $2`, userID, contactID).Scan(&b.Groups, &b.Status)
	if err == pgx.ErrNoRows {
		return proto.DefaultBoundaries(), nil
	}
	return b, err
}

// SetBoundaries stores what the user allows a contact; all allowed removes the row.
func (d *DB) SetBoundaries(ctx context.Context, userID, contactID int64, b proto.Boundaries) error {
	if b == proto.DefaultBoundaries() {
		_, err := d.pool.Exec(ctx, "DELETE FROM boundaries WHERE user_id = $1 AND contact_id = $2", userID, contactID)
		return err
	}
	_, err := d.pool.Exec(ctx,
		`INSERT INTO boundaries (user_id, contact_id, allow_groups, allow_status)
		 VALUES ($1, $2, $3, $4)
		 ON CONFLICT (user_id, contact_id)
		 DO UPDATE SET allow_groups = $3, allow_status = $4`, userID, contactID, b.Groups, b.Status)
	return err
}

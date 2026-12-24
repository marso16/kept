package service

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"kept/internal/db"
	"kept/internal/proto"
)

// Contact requests. Nobody can browse users: you find someone by their exact
// handle ("name.1234") or their invite link, and you can only message people
// who accepted you. Declines and blocks are never revealed to the other person.

const (
	// Handle lookups per user per hour, found or not, so handles cannot be guessed.
	lookupsPerHour = 20
	// Extra invite links that can be active at once.
	maxActiveInvites = 20
)

// Choices for how long an extra link works: an hour, a day, a week, a month.
var inviteHours = []int64{1, 24, 24 * 7, 24 * 30}

func itoa(n int64) string { return strconv.FormatInt(n, 10) }

func FormatHandle(username string, discriminator int16) string {
	return fmt.Sprintf("%s.%04d", username, discriminator)
}

// ParseHandle reads "name.1234" (a leading "@" is allowed).
func ParseHandle(handle string) (string, int16, bool) {
	h := strings.TrimLeft(strings.TrimSpace(handle), "@")
	dot := strings.LastIndex(h, ".")
	if dot < 0 {
		return "", 0, false
	}
	name, digits := h[:dot], h[dot+1:]
	if name == "" || len(digits) != 4 {
		return "", 0, false
	}
	for i := 0; i < len(digits); i++ {
		if digits[i] < '0' || digits[i] > '9' {
			return "", 0, false
		}
	}
	n, _ := strconv.Atoi(digits)
	return name, int16(n), true
}

func (s *Service) lookupLimit(u db.User) error {
	if !s.Limiter.Hit("lookup:"+itoa(u.ID), lookupsPerHour, time.Hour) {
		return ErrTooManyRequests
	}
	return nil
}

// cleanNote trims the note, drops control characters, and treats blank as no note.
func cleanNote(note *string) (*string, error) {
	if note == nil {
		return nil, nil
	}
	cleaned := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, strings.TrimSpace(*note))
	if utf8.RuneCountInString(cleaned) > proto.MaxNoteChars {
		return nil, BadRequest("a note can be at most %d characters", proto.MaxNoteChars)
	}
	if cleaned == "" {
		return nil, nil
	}
	return &cleaned, nil
}

func (s *Service) RequestByHandle(ctx context.Context, me db.User, handle string, note *string) (proto.RequestResult, error) {
	note, err := cleanNote(note)
	if err != nil {
		return proto.RequestResult{}, err
	}
	if err := s.lookupLimit(me); err != nil {
		return proto.RequestResult{}, err
	}
	name, disc, ok := ParseHandle(handle)
	if !ok {
		return proto.RequestResult{}, BadRequest("a handle looks like name.1234")
	}
	target, err := s.DB.UserByHandle(ctx, name, disc)
	if err != nil {
		return proto.RequestResult{}, err
	}
	if target == nil {
		return proto.RequestResult{}, NotFound("no one has that handle")
	}
	return s.request(ctx, me, *target, note)
}

func (s *Service) request(ctx context.Context, me, target db.User, note *string) (proto.RequestResult, error) {
	if target.ID == me.ID {
		return proto.RequestResult{}, BadRequest("that is your own handle")
	}
	pending := proto.RequestResult{Username: target.Username, Outcome: proto.OutcomePending}
	row, err := s.DB.ContactBetween(ctx, me.ID, target.ID)
	if err != nil {
		return proto.RequestResult{}, err
	}
	if row == nil {
		return s.sendFreshRequest(ctx, me, target, note)
	}
	theyAsked := row.RequesterID == target.ID
	switch {
	case row.Status == "accepted":
		return proto.RequestResult{}, Conflict("you are already contacts")
	// They asked first, so asking back means yes.
	case row.Status == "pending" && theyAsked:
		return s.connect(ctx, me, target)
	case row.Status == "pending":
		return pending, nil
	// You declined them earlier and changed your mind: this is your request now.
	case row.Status == "declined" && theyAsked:
		return s.sendFreshRequest(ctx, me, target, note)
	// They declined you; keep that private and keep looking pending.
	case row.Status == "declined":
		return pending, nil
	case row.Status == "blocked" && row.BlockedBy != nil && *row.BlockedBy == me.ID:
		return proto.RequestResult{}, Conflict("unblock this person first")
	default:
		// They blocked you; never reveal it.
		return pending, nil
	}
}

func (s *Service) sendFreshRequest(ctx context.Context, me, target db.User, note *string) (proto.RequestResult, error) {
	if err := s.DB.PutRequest(ctx, me.ID, target.ID, note); err != nil {
		return proto.RequestResult{}, err
	}
	s.Hub.Send(target.ID, proto.EvContactRequest(me.Username, note))
	s.Hub.Send(me.ID, proto.EvContactsChanged())
	// A request waits in Contacts anyway, so quiet time simply skips this one.
	var to []int64
	if !s.QuietNow(ctx, target.ID) {
		to = []int64{target.ID}
	}
	body := me.Username + " wants to connect with you"
	if note != nil {
		body = me.Username + " wants to connect: " + *note
	}
	s.Notify(to, Notification{Title: "New contact request", Body: body, Tag: "contacts", URL: "/?panel=contacts"})
	return proto.RequestResult{Username: target.Username, Outcome: proto.OutcomePending}, nil
}

func (s *Service) connect(ctx context.Context, me, other db.User) (proto.RequestResult, error) {
	if err := s.DB.PutContact(ctx, other.ID, me.ID, "accepted", nil); err != nil {
		return proto.RequestResult{}, err
	}
	s.Hub.Send(other.ID, proto.EvContactAccepted(me.Username))
	s.Hub.Send(me.ID, proto.EvContactAccepted(other.Username))
	s.Notify([]int64{other.ID}, Notification{
		Title: me.Username, Body: "You and " + me.Username + " are now contacts",
		Tag: "contacts", URL: "/?panel=contacts",
	})
	return proto.RequestResult{Username: other.Username, Outcome: proto.OutcomeAccepted}, nil
}

// AcceptInvite: the owner of an invite link already said yes by sharing it.
func (s *Service) AcceptInvite(ctx context.Context, me db.User, code string) (proto.RequestResult, error) {
	owner, extra, err := s.findInvite(ctx, me, code)
	if err != nil {
		return proto.RequestResult{}, err
	}
	if owner.ID == me.ID {
		return proto.RequestResult{}, BadRequest("that is your own invite link")
	}
	row, err := s.DB.ContactBetween(ctx, me.ID, owner.ID)
	if err != nil {
		return proto.RequestResult{}, err
	}
	switch {
	case row != nil && row.Status == "accepted":
		return proto.RequestResult{Username: owner.Username, Outcome: proto.OutcomeAccepted}, nil
	case row != nil && row.Status == "blocked" && row.BlockedBy != nil && *row.BlockedBy == me.ID:
		return proto.RequestResult{}, Conflict("unblock this person first")
	// The owner blocked you: look like a normal pending request.
	case row != nil && row.Status == "blocked":
		return proto.RequestResult{Username: owner.Username, Outcome: proto.OutcomePending}, nil
	}
	// Only a link that actually connects someone counts as used.
	if extra {
		used, err := s.DB.UseInvite(ctx, code)
		if err != nil {
			return proto.RequestResult{}, err
		}
		if !used {
			return proto.RequestResult{}, errInvalidInvite()
		}
	}
	return s.connect(ctx, me, owner)
}

func errInvalidInvite() error {
	return NotFound("this invite link is invalid, used up, expired or was replaced")
}

// findInvite: the owner of a usable link, and whether it is an extra (limited) link.
func (s *Service) findInvite(ctx context.Context, me db.User, code string) (db.User, bool, error) {
	if err := s.lookupLimit(me); err != nil {
		return db.User{}, false, err
	}
	owner, err := s.DB.UserByInviteCode(ctx, code)
	if err != nil {
		return db.User{}, false, err
	}
	if owner != nil {
		return *owner, false, nil
	}
	if owner, err = s.DB.ExtraInviteOwner(ctx, code); err != nil {
		return db.User{}, false, err
	}
	if owner == nil {
		return db.User{}, false, errInvalidInvite()
	}
	return *owner, true, nil
}

func (s *Service) InviteOwner(ctx context.Context, me db.User, code string) (db.User, error) {
	owner, _, err := s.findInvite(ctx, me, code)
	return owner, err
}

func (s *Service) CreateInvite(ctx context.Context, me db.User, opts proto.NewInvite) (proto.InviteLink, error) {
	if opts.MaxUses != nil && (*opts.MaxUses < 1 || *opts.MaxUses > 100) {
		return proto.InviteLink{}, BadRequest("a link can be for 1 to 100 people")
	}
	if opts.ExpiresInHours != nil && !slices.Contains(inviteHours, *opts.ExpiresInHours) {
		return proto.InviteLink{}, BadRequest("a link can last an hour, a day, a week or a month")
	}
	active, err := s.DB.ActiveInvites(ctx, me.ID)
	if err != nil {
		return proto.InviteLink{}, err
	}
	if len(active) >= maxActiveInvites {
		return proto.InviteLink{}, Conflict("you can have %d extra links at once; revoke one first", maxActiveInvites)
	}
	return s.DB.CreateInvite(ctx, me.ID, NewInviteCode(), opts.MaxUses, opts.ExpiresInHours)
}

func (s *Service) RevokeInvite(ctx context.Context, me db.User, code string) error {
	done, err := s.DB.RevokeInvite(ctx, me.ID, code)
	if err != nil {
		return err
	}
	if !done {
		return NotFound("no such invite link")
	}
	return nil
}

// SetBoundaries: what you allow one contact. Changing status sharing changes
// what both of you see, so both lists refresh.
func (s *Service) SetBoundaries(ctx context.Context, me db.User, username string, b proto.Boundaries) error {
	peer, err := s.other(ctx, username)
	if err != nil {
		return err
	}
	if ok, err := s.DB.AreContacts(ctx, me.ID, peer.ID); err != nil {
		return err
	} else if !ok {
		return NotFound("no such contact")
	}
	before, err := s.DB.Boundaries(ctx, me.ID, peer.ID)
	if err != nil {
		return err
	}
	if err := s.DB.SetBoundaries(ctx, me.ID, peer.ID, b); err != nil {
		return err
	}
	s.Hub.Send(me.ID, proto.EvContactsChanged())
	if before.Status != b.Status {
		s.Hub.Send(peer.ID, proto.EvContactsChanged())
	}
	return nil
}

// other looks up the other side of an existing relationship by username.
func (s *Service) other(ctx context.Context, username string) (db.User, error) {
	u, err := s.DB.UserByName(ctx, username)
	if err != nil {
		return db.User{}, err
	}
	if u == nil {
		return db.User{}, NotFound("no such request or contact")
	}
	return *u, nil
}

func (s *Service) AcceptContact(ctx context.Context, me db.User, username string) error {
	requester, err := s.other(ctx, username)
	if err != nil {
		return err
	}
	row, err := s.DB.ContactBetween(ctx, me.ID, requester.ID)
	if err != nil {
		return err
	}
	if row == nil || row.Status != "pending" || row.AddresseeID != me.ID {
		return NotFound("no such request")
	}
	_, err = s.connect(ctx, me, requester)
	return err
}

// DeclineContact: the requester is not told; their request stays "pending" for them.
func (s *Service) DeclineContact(ctx context.Context, me db.User, username string) error {
	requester, err := s.other(ctx, username)
	if err != nil {
		return err
	}
	row, err := s.DB.ContactBetween(ctx, me.ID, requester.ID)
	if err != nil {
		return err
	}
	if row == nil || row.Status != "pending" || row.AddresseeID != me.ID {
		return NotFound("no such request")
	}
	if err := s.DB.SetContactStatus(ctx, me.ID, requester.ID, "declined"); err != nil {
		return err
	}
	s.Hub.Send(me.ID, proto.EvContactsChanged())
	return nil
}

// RemoveContact removes a contact, or cancels a request you sent.
func (s *Service) RemoveContact(ctx context.Context, me db.User, username string) error {
	peer, err := s.other(ctx, username)
	if err != nil {
		return err
	}
	row, err := s.DB.ContactBetween(ctx, me.ID, peer.ID)
	if err != nil {
		return err
	}
	var notifyPeer bool
	switch {
	case row != nil && row.Status == "accepted":
		notifyPeer = true
	case row != nil && row.Status == "pending" && row.RequesterID == me.ID:
		notifyPeer = true
	// A request they declined: cancelling it is silent too.
	case row != nil && row.Status == "declined" && row.RequesterID == me.ID:
		notifyPeer = false
	default:
		return NotFound("no such request or contact")
	}
	if err := s.DB.DeleteContact(ctx, me.ID, peer.ID); err != nil {
		return err
	}
	// No longer contacts: the chat between them is deleted for both.
	if row.Status == "accepted" {
		if err := s.DeleteDirect(ctx, me.ID, peer.ID); err != nil {
			return err
		}
	}
	s.Hub.Send(me.ID, proto.EvContactsChanged())
	if notifyPeer {
		s.Hub.Send(peer.ID, proto.EvContactsChanged())
	}
	return nil
}

// Block ends any contact or request and stops new ones. The blocked person is not told.
func (s *Service) Block(ctx context.Context, me db.User, username string) error {
	peer, err := s.other(ctx, username)
	if err != nil {
		return err
	}
	if peer.ID == me.ID {
		return BadRequest("you cannot block yourself")
	}
	if err := s.DB.PutContact(ctx, me.ID, peer.ID, "blocked", &me.ID); err != nil {
		return err
	}
	// Blocking deletes the chat between them, for both.
	if err := s.DeleteDirect(ctx, me.ID, peer.ID); err != nil {
		return err
	}
	s.Hub.Send(me.ID, proto.EvContactsChanged())
	return nil
}

func (s *Service) Unblock(ctx context.Context, me db.User, username string) error {
	peer, err := s.other(ctx, username)
	if err != nil {
		return err
	}
	row, err := s.DB.ContactBetween(ctx, me.ID, peer.ID)
	if err != nil {
		return err
	}
	if row == nil || row.BlockedBy == nil || *row.BlockedBy != me.ID {
		return NotFound("you have not blocked this person")
	}
	if err := s.DB.DeleteContact(ctx, me.ID, peer.ID); err != nil {
		return err
	}
	s.Hub.Send(me.ID, proto.EvContactsChanged())
	return nil
}

// ContactList: the user's contacts and requests, with live presence.
func (s *Service) ContactList(ctx context.Context, me db.User) (proto.ContactList, error) {
	return s.DB.ContactList(ctx, me.ID, s.Hub.IsOnline)
}

// ---------- presence: online status, shared only between contacts who both allow it ----------

func (s *Service) announcePresence(ctx context.Context, u db.User, p proto.Presence) error {
	audience, err := s.DB.PresenceAudience(ctx, u.ID)
	if err != nil {
		return err
	}
	ev := proto.EvPresence(u.Username, &p)
	for _, c := range audience {
		s.Hub.Send(c, ev)
	}
	return nil
}

func (s *Service) CameOnline(ctx context.Context, u db.User) error {
	return s.announcePresence(ctx, u, proto.Presence{Online: true})
}

func (s *Service) WentOffline(ctx context.Context, u db.User) error {
	last, err := s.DB.TouchLastSeen(ctx, u.ID)
	if err != nil {
		return err
	}
	return s.announcePresence(ctx, u, proto.Presence{Online: false, LastSeen: &last})
}

// SetPresenceVisible: turning presence on or off changes what both sides may
// see, so every contact refetches their list (which applies the rules).
func (s *Service) SetPresenceVisible(ctx context.Context, u db.User, show bool) error {
	if err := s.DB.SetShowPresence(ctx, u.ID, show); err != nil {
		return err
	}
	s.Hub.Send(u.ID, proto.EvContactsChanged())
	ids, err := s.DB.ContactIDs(ctx, u.ID)
	if err != nil {
		return err
	}
	for _, c := range ids {
		s.Hub.Send(c, proto.EvContactsChanged())
	}
	return nil
}

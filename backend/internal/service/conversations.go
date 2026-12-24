package service

import (
	"context"
	"slices"
	"strings"
	"unicode/utf8"

	"kept/internal/db"
	"kept/internal/proto"
)

// Direct chats and groups. Every action checks membership first, and a
// conversation you are not in looks the same as one that does not exist.

func errNoConversation() error { return NotFound("no such conversation") }

func (s *Service) Membership(ctx context.Context, me db.User, id int64) (db.Membership, error) {
	m, err := s.DB.Membership(ctx, id, me.ID)
	if err != nil {
		return db.Membership{}, err
	}
	if m == nil {
		return db.Membership{}, errNoConversation()
	}
	return *m, nil
}

func (s *Service) Summary(ctx context.Context, me db.User, id int64) (proto.Conversation, error) {
	list, err := s.DB.Conversations(ctx, me, &id)
	if err != nil {
		return proto.Conversation{}, err
	}
	if len(list) == 0 {
		return proto.Conversation{}, errNoConversation()
	}
	return list[len(list)-1], nil
}

func (s *Service) Conversations(ctx context.Context, me db.User) ([]proto.Conversation, error) {
	return s.DB.Conversations(ctx, me, nil)
}

// Announce tells every member to refetch the conversation.
func (s *Service) Announce(ctx context.Context, id int64) error {
	members, err := s.DB.MemberIDs(ctx, id)
	if err != nil {
		return err
	}
	ev := proto.EvConversationChanged(id)
	for _, m := range members {
		s.Hub.Send(m, ev)
	}
	return nil
}

// contact finds a contact by username; the same error otherwise, so this cannot probe names.
func (s *Service) contact(ctx context.Context, me db.User, username string) (db.User, error) {
	notContact := Forbidden("%s is not one of your contacts", username)
	u, err := s.DB.UserByName(ctx, username)
	if err != nil {
		return db.User{}, err
	}
	if u == nil {
		return db.User{}, notContact
	}
	if ok, err := s.DB.AreContacts(ctx, me.ID, u.ID); err != nil {
		return db.User{}, err
	} else if !ok {
		return db.User{}, notContact
	}
	return *u, nil
}

// addable: a contact who also allows you to add them to groups.
func (s *Service) addable(ctx context.Context, me db.User, username string) (db.User, error) {
	u, err := s.contact(ctx, me, username)
	if err != nil {
		return db.User{}, err
	}
	b, err := s.DB.Boundaries(ctx, u.ID, me.ID)
	if err != nil {
		return db.User{}, err
	}
	if !b.Groups {
		return db.User{}, Forbidden("%s prefers not to be added to groups", username)
	}
	return u, nil
}

func (s *Service) OpenDirect(ctx context.Context, me db.User, username string) (proto.Conversation, error) {
	other, err := s.contact(ctx, me, username)
	if err != nil {
		return proto.Conversation{}, err
	}
	id, err := s.DB.DirectConversation(ctx, me.ID, other.ID)
	if err != nil {
		return proto.Conversation{}, err
	}
	return s.Summary(ctx, me, id)
}

func cleanTitle(title string) (string, error) {
	t := strings.TrimSpace(title)
	if t == "" || utf8.RuneCountInString(t) > 64 {
		return "", BadRequest("a group name needs 1 to 64 characters")
	}
	return t, nil
}

// CreateGroup: groups only include your own contacts, so nobody is added by
// a stranger, and only those who allow you to add them.
func (s *Service) CreateGroup(ctx context.Context, me db.User, title string, usernames []string) (proto.Conversation, error) {
	title, err := cleanTitle(title)
	if err != nil {
		return proto.Conversation{}, err
	}
	if len(usernames) == 0 {
		return proto.Conversation{}, BadRequest("add at least one contact")
	}
	if len(usernames)+1 > proto.MaxGroupMembers {
		return proto.Conversation{}, BadRequest("a group can have at most %d people", proto.MaxGroupMembers)
	}
	ids := make([]int64, 0, len(usernames))
	for _, name := range usernames {
		u, err := s.addable(ctx, me, name)
		if err != nil {
			return proto.Conversation{}, err
		}
		ids = append(ids, u.ID)
	}
	id, err := s.DB.CreateGroup(ctx, me.ID, title, ids)
	if err != nil {
		return proto.Conversation{}, err
	}
	if err := s.Announce(ctx, id); err != nil {
		return proto.Conversation{}, err
	}
	return s.Summary(ctx, me, id)
}

func (s *Service) ownedGroup(ctx context.Context, me db.User, id int64) error {
	m, err := s.Membership(ctx, me, id)
	if err != nil {
		return err
	}
	if m.Kind != proto.KindGroup {
		return BadRequest("this is not a group")
	}
	if m.Role != proto.RoleOwner {
		return Forbidden("only the group owner can do that")
	}
	return nil
}

func (s *Service) RenameGroup(ctx context.Context, me db.User, id int64, title string) (proto.Conversation, error) {
	if err := s.ownedGroup(ctx, me, id); err != nil {
		return proto.Conversation{}, err
	}
	title, err := cleanTitle(title)
	if err != nil {
		return proto.Conversation{}, err
	}
	if err := s.DB.RenameGroup(ctx, id, title); err != nil {
		return proto.Conversation{}, err
	}
	if err := s.Announce(ctx, id); err != nil {
		return proto.Conversation{}, err
	}
	return s.Summary(ctx, me, id)
}

func (s *Service) AddMember(ctx context.Context, me db.User, id int64, username string) (proto.Conversation, error) {
	if err := s.ownedGroup(ctx, me, id); err != nil {
		return proto.Conversation{}, err
	}
	u, err := s.addable(ctx, me, username)
	if err != nil {
		return proto.Conversation{}, err
	}
	members, err := s.DB.MemberIDs(ctx, id)
	if err != nil {
		return proto.Conversation{}, err
	}
	if len(members) >= proto.MaxGroupMembers {
		return proto.Conversation{}, BadRequest("this group is full")
	}
	added, err := s.DB.AddMember(ctx, id, u.ID)
	if err != nil {
		return proto.Conversation{}, err
	}
	if !added {
		return proto.Conversation{}, Conflict("%s is already in the group", username)
	}
	if err := s.Announce(ctx, id); err != nil {
		return proto.Conversation{}, err
	}
	return s.Summary(ctx, me, id)
}

// RemoveMember: removing yourself is leaving; removing someone else needs ownership.
func (s *Service) RemoveMember(ctx context.Context, me db.User, id int64, username string) error {
	leaving := strings.EqualFold(username, me.Username)
	m, err := s.Membership(ctx, me, id)
	if err != nil {
		return err
	}
	if m.Kind != proto.KindGroup {
		return BadRequest("you cannot leave a direct chat")
	}
	target := me
	if !leaving {
		if err := s.ownedGroup(ctx, me, id); err != nil {
			return err
		}
		u, err := s.DB.UserByName(ctx, username)
		if err != nil {
			return err
		}
		if u == nil {
			return NotFound("%s is not in this group", username)
		}
		target = *u
	}
	// If this empties the group it is deleted, so note its files first.
	files, err := s.DB.ConversationFiles(ctx, id)
	if err != nil {
		return err
	}
	removed, err := s.DB.RemoveMember(ctx, id, target.ID)
	if err != nil {
		return err
	}
	if !removed {
		return NotFound("%s is not in this group", username)
	}
	s.Hub.Send(target.ID, proto.EvConversationRemoved(id))
	left, err := s.DB.MemberIDs(ctx, id)
	if err != nil {
		return err
	}
	if len(left) == 0 {
		s.DeleteFiles(files)
		return nil
	}
	return s.Announce(ctx, id)
}

// SetColor: your own colour for a chat; only your devices see it.
func (s *Service) SetColor(ctx context.Context, me db.User, id int64, color *string) (proto.Conversation, error) {
	if _, err := s.Membership(ctx, me, id); err != nil {
		return proto.Conversation{}, err
	}
	if color != nil && !slices.Contains(proto.ChatColors, *color) {
		return proto.Conversation{}, BadRequest("unknown chat colour")
	}
	if err := s.DB.SetChatColor(ctx, id, me.ID, color); err != nil {
		return proto.Conversation{}, err
	}
	// My other devices pick it up too.
	s.Hub.Send(me.ID, proto.EvConversationChanged(id))
	return s.Summary(ctx, me, id)
}

// deleteChat deletes a direct chat for both people, files included, and tells their devices.
func (s *Service) deleteChat(ctx context.Context, id int64) error {
	files, err := s.DB.ConversationFiles(ctx, id)
	if err != nil {
		return err
	}
	members, err := s.DB.MemberIDs(ctx, id)
	if err != nil {
		return err
	}
	if err := s.DB.DeleteConversation(ctx, id); err != nil {
		return err
	}
	s.DeleteFiles(files)
	for _, m := range members {
		s.Hub.Send(m, proto.EvConversationRemoved(id))
	}
	return nil
}

// DeleteDirect: two people stopped being contacts; their direct chat goes, for both.
func (s *Service) DeleteDirect(ctx context.Context, a, b int64) error {
	id, err := s.DB.DirectBetween(ctx, a, b)
	if err != nil || id == nil {
		return err
	}
	return s.deleteChat(ctx, *id)
}

// SweepChatsWithoutContact (hourly): any direct chat whose two people are no
// longer contacts is deleted.
func (s *Service) SweepChatsWithoutContact(ctx context.Context) error {
	ids, err := s.DB.ChatsWithoutContact(ctx)
	if err != nil {
		return err
	}
	for _, id := range ids {
		if err := s.deleteChat(ctx, id); err != nil {
			return err
		}
	}
	return nil
}

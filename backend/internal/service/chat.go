package service

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"kept/internal/db"
	"kept/internal/proto"
)

// CheckBody: a message needs text, unless it carries files.
func CheckBody(body string, hasFiles bool) error {
	if strings.TrimSpace(body) == "" && !hasFiles {
		return BadRequest("message is empty")
	}
	// Sealed text is checked for size on the device; here only its envelope.
	if strings.HasPrefix(body, proto.SealedPrefix) {
		if len(body) > proto.MaxSealedChars {
			return BadRequest("message is too long")
		}
		return nil
	}
	if utf8.RuneCountInString(body) > proto.MaxBodyChars {
		return BadRequest("message exceeds %d characters", proto.MaxBodyChars)
	}
	return nil
}

// CanWrite: you may write in a conversation you belong to; in a direct chat
// the other person must also still be your contact (so blocking and
// removing work). It returns the members.
func (s *Service) CanWrite(ctx context.Context, me db.User, conversationID int64) ([]int64, error) {
	m, err := s.Membership(ctx, me, conversationID)
	if err != nil {
		return nil, err
	}
	members, err := s.DB.MemberIDs(ctx, conversationID)
	if err != nil {
		return nil, err
	}
	if m.Kind == proto.KindDirect {
		ok := false
		for _, id := range members {
			if id != me.ID {
				if ok, err = s.DB.AreContacts(ctx, me.ID, id); err != nil {
					return nil, err
				}
				break
			}
		}
		if !ok {
			return nil, Forbidden("you can only message your contacts")
		}
	}
	return members, nil
}

func isWordChar(r rune) bool { return r == '_' || unicode.IsLetter(r) || unicode.IsNumber(r) }

// Mentioned: members named with @username in body (any case), or everyone
// with @everyone; never the writer.
func Mentioned(body string, members []db.User, writer int64) []int64 {
	var found []int64
	prev := rune(-1)
	for i, c := range body {
		startsWord := prev == -1 || !isWordChar(prev)
		prev = c
		if c != '@' || !startsWord {
			continue
		}
		rest := body[i+1:]
		n := strings.IndexFunc(rest, func(ch rune) bool {
			return !(ch < 128 && (ch == '_' || unicode.IsLetter(ch) || unicode.IsDigit(ch)))
		})
		if n < 0 {
			n = len(rest)
		}
		name := rest[:n]
		if strings.EqualFold(name, "everyone") {
			for _, m := range members {
				found = append(found, m.ID)
			}
		} else {
			for _, m := range members {
				if strings.EqualFold(m.Username, name) {
					found = append(found, m.ID)
					break
				}
			}
		}
	}
	found = slices.DeleteFunc(found, func(id int64) bool { return id == writer })
	slices.Sort(found)
	return slices.Compact(found)
}

// recordMentions records who a group message mentions; direct chats have
// none. The device names them (without "@"), since the text is sealed.
func (s *Service) recordMentions(ctx context.Context, writer int64, m proto.Message, names []string) ([]int64, error) {
	group, err := s.DB.IsGroup(ctx, m.ConversationID)
	if err != nil || !group {
		return nil, err
	}
	members, err := s.DB.MemberNames(ctx, m.ConversationID)
	if err != nil {
		return nil, err
	}
	var named []string
	for i, n := range names {
		if i == 64 {
			break
		}
		named = append(named, "@"+n)
	}
	ids := Mentioned(strings.Join(named, " "), members, writer)
	return ids, s.DB.SetMentions(ctx, m.ID, ids)
}

func (s *Service) sendAll(members []int64, ev proto.ServerEvent) {
	for _, m := range members {
		s.Hub.Send(m, ev)
	}
}

// Outgoing is a message as a device sends it.
type Outgoing struct {
	// Sealed on the device.
	Body        string
	ReplyTo     *int64
	Attachments []int64
	// Makes sending again safe (see Deliver).
	ClientKey *string
	// Who a group message mentions; the server cannot read the text.
	Mentions []string
	// Scheduled messages were sealed when written; the chat's key may have changed since.
	AnyEpoch bool
}

// Longest key a device may send with a message.
const maxClientKey = 64

// Deliver sends a message. With a client key, sending it again (after a lost
// connection) returns the message already stored instead of a copy; that
// copy goes back to the sender's devices only.
func (s *Service) Deliver(ctx context.Context, sender db.User, conversationID int64, out Outgoing) (proto.Message, error) {
	key := out.ClientKey
	if key != nil && *key == "" {
		key = nil
	}
	if key != nil && len(*key) > maxClientKey {
		return proto.Message{}, BadRequest("client_key is too long")
	}
	if key != nil {
		sent, err := s.DB.MessageByClientKey(ctx, sender.ID, *key)
		if err != nil {
			return proto.Message{}, err
		}
		if sent != nil {
			sent.ClientKey = key
			s.Hub.Send(sender.ID, proto.EvMessage(*sent))
			return *sent, nil
		}
	}
	attachments := slices.Clone(out.Attachments)
	slices.Sort(attachments)
	attachments = slices.Compact(attachments)
	if len(attachments) > proto.MaxAttachmentsPerMessage {
		return proto.Message{}, BadRequest("a message can carry at most %d files", proto.MaxAttachmentsPerMessage)
	}
	if err := CheckBody(out.Body, len(attachments) > 0); err != nil {
		return proto.Message{}, err
	}
	members, err := s.CanWrite(ctx, sender, conversationID)
	if err != nil {
		return proto.Message{}, err
	}
	if err := s.CheckSealed(ctx, conversationID, out.Body, out.AnyEpoch); err != nil {
		return proto.Message{}, err
	}
	if out.ReplyTo != nil {
		quoted, err := s.DB.MessageMeta(ctx, *out.ReplyTo)
		if err != nil {
			return proto.Message{}, err
		}
		if quoted == nil || quoted.ConversationID != conversationID {
			return proto.Message{}, BadRequest("you can only reply to a message in this conversation")
		}
	}
	inserted, err := s.DB.InsertMessage(ctx, conversationID, sender, out.Body, out.ReplyTo, attachments, key)
	if err != nil && key != nil && db.IsUniqueViolation(err) {
		// The same message, sent twice at once: the other send stored it.
		inserted, err = s.DB.MessageByClientKey(ctx, sender.ID, *key)
	}
	if err != nil {
		return proto.Message{}, err
	}
	if inserted == nil {
		return proto.Message{}, BadRequest("those files cannot be sent: upload them to this chat first")
	}
	m := *inserted
	m.ClientKey = key
	mentions, err := s.recordMentions(ctx, sender.ID, m, out.Mentions)
	if err != nil {
		return proto.Message{}, err
	}
	s.sendAll(members, proto.EvMessage(m))
	s.NotifyMembers(ctx, sender, members, m, mentions)
	return m, nil
}

// NotifyMembers pushes a notification to everyone else in the conversation.
// People mentioned are told so, and may hear it even while quiet.
func (s *Service) NotifyMembers(ctx context.Context, sender db.User, members []int64, m proto.Message, mentions []int64) {
	var others []int64
	for _, id := range members {
		if id != sender.ID {
			others = append(others, id)
		}
	}
	if len(others) == 0 || s.Push == nil {
		return
	}
	// The text is sealed: devices that can open it (browsers) show it; the
	// rest say what kind of message it is.
	isSealed := strings.HasPrefix(m.Body, proto.SealedPrefix)
	var text string
	switch {
	case m.Poll != nil && m.Poll.Kind == proto.PollKindPoll:
		text = "Poll"
	case m.Poll != nil:
		text = "Shared list"
	case m.Location != nil && m.Location.LiveUntil != nil:
		text = "📍 Sharing their live location"
	case m.Location != nil:
		text = "📍 Shared a location"
	case len(m.Attachments) > 0:
		text = describeFiles(m)
	case isSealed:
		text = "New message"
	default:
		text = Preview(m.Body)
	}
	// Browsers open it themselves (sw.js); kept small to fit a notification.
	var sealed *string
	if isSealed && m.Poll == nil && m.Location == nil && len(m.Body) <= 3000 {
		body := m.Body
		sealed = &body
	}
	// Groups show their name as the title; direct chats show the sender.
	group, _ := s.DB.ConversationTitle(ctx, m.ConversationID)
	title, body, mentionBody := sender.Username, text, text
	if group != nil {
		title = *group
		body = sender.Username + ": " + text
		mentionBody = sender.Username + " mentioned you: " + text
	}
	// Quiet recipients get a summary later instead (unless the sender breaks through).
	now := s.FilterPush(ctx, others, sender.ID, m.ConversationID, PingMessage, mentions)
	var named, rest []int64
	for _, id := range now {
		if slices.Contains(mentions, id) {
			named = append(named, id)
		} else {
			rest = append(rest, id)
		}
	}
	tag := fmt.Sprintf("conv-%d", m.ConversationID)
	url := fmt.Sprintf("/?c=%d", m.ConversationID)
	if len(named) > 0 {
		prefix := ""
		if group != nil {
			prefix = sender.Username + " mentioned you: "
		}
		s.Notify(named, Notification{Title: title, Body: mentionBody, Tag: tag, URL: url, Sealed: sealed, Prefix: &prefix})
	}
	var prefix *string
	if sealed != nil {
		p := ""
		if group != nil {
			p = sender.Username + ": "
		}
		prefix = &p
	}
	s.Notify(rest, Notification{Title: title, Body: body, Tag: tag, URL: url, Sealed: sealed, Prefix: prefix})
}

func describeFiles(m proto.Message) string {
	if len(m.Attachments) == 1 && m.Attachments[0].Voice != nil {
		secs := (m.Attachments[0].Voice.DurationMs + 500) / 1000
		return fmt.Sprintf("Voice message %d:%02d", secs/60, secs%60)
	}
	count, images := len(m.Attachments), 0
	for _, a := range m.Attachments {
		if a.HasThumb {
			images++
		}
	}
	switch {
	case count == 1 && images == count:
		return "Photo"
	case images == count:
		return fmt.Sprintf("%d photos", count)
	case count == 1:
		return "File"
	default:
		return fmt.Sprintf("%d files", count)
	}
}

// ownMessage: your own message, not yet deleted, in a conversation you are still in.
func (s *Service) ownMessage(ctx context.Context, me db.User, id int64) (db.MessageMeta, error) {
	notFound := NotFound("no such message of yours")
	meta, err := s.DB.MessageMeta(ctx, id)
	if err != nil {
		return db.MessageMeta{}, err
	}
	if meta == nil || meta.SenderID != me.ID || meta.Deleted {
		return db.MessageMeta{}, notFound
	}
	if _, err := s.Membership(ctx, me, meta.ConversationID); err != nil {
		return db.MessageMeta{}, notFound
	}
	return *meta, nil
}

// BroadcastUpdate sends the message as it is now to every member.
func (s *Service) BroadcastUpdate(ctx context.Context, meta db.MessageMeta, id int64) (proto.Message, error) {
	m, err := s.DB.Message(ctx, id)
	if err != nil {
		return proto.Message{}, err
	}
	if m == nil {
		return proto.Message{}, NotFound("no such message")
	}
	members, err := s.DB.MemberIDs(ctx, meta.ConversationID)
	if err != nil {
		return proto.Message{}, err
	}
	s.sendAll(members, proto.EvMessageUpdated(*m))
	return *m, nil
}

func (s *Service) Edit(ctx context.Context, me db.User, id int64, body string, mentions []string) (proto.Message, error) {
	meta, err := s.ownMessage(ctx, me, id)
	if err != nil {
		return proto.Message{}, err
	}
	current, err := s.DB.Message(ctx, id)
	if err != nil {
		return proto.Message{}, err
	}
	if current != nil && current.Poll != nil {
		return proto.Message{}, Forbidden("polls and lists cannot be edited")
	}
	// Clearing the text is fine only if the message still has files.
	if err := CheckBody(body, current != nil && len(current.Attachments) > 0); err != nil {
		return proto.Message{}, err
	}
	if db.NowMillis()-meta.SentAt > proto.EditWindowMs {
		return proto.Message{}, Forbidden("messages can only be edited for 15 minutes")
	}
	if _, err := s.CanWrite(ctx, me, meta.ConversationID); err != nil {
		return proto.Message{}, err
	}
	if err := s.CheckSealed(ctx, meta.ConversationID, body, false); err != nil {
		return proto.Message{}, err
	}
	if err := s.DB.EditMessage(ctx, id, body); err != nil {
		return proto.Message{}, err
	}
	m, err := s.BroadcastUpdate(ctx, meta, id)
	if err != nil {
		return proto.Message{}, err
	}
	// Mentions follow the new text; nobody is notified again.
	_, err = s.recordMentions(ctx, me.ID, m, mentions)
	return m, err
}

// writableMessage: a message that is not deleted, in a chat you can write
// in; a chat you are not in looks like no such message.
func (s *Service) writableMessage(ctx context.Context, me db.User, id int64) (db.MessageMeta, error) {
	notFound := NotFound("no such message")
	meta, err := s.DB.MessageMeta(ctx, id)
	if err != nil {
		return db.MessageMeta{}, err
	}
	if meta == nil || meta.Deleted {
		return db.MessageMeta{}, notFound
	}
	if _, err := s.CanWrite(ctx, me, meta.ConversationID); err != nil {
		if IsNotFound(err) {
			return db.MessageMeta{}, notFound
		}
		return db.MessageMeta{}, err
	}
	return *meta, nil
}

// Pin pins a message to the top of the chat, or unpins it. Anyone who can
// write in the chat may do either.
func (s *Service) Pin(ctx context.Context, me db.User, id int64, pin bool) (proto.Message, error) {
	meta, err := s.writableMessage(ctx, me, id)
	if err != nil {
		return proto.Message{}, err
	}
	m, err := s.DB.Message(ctx, id)
	if err != nil {
		return proto.Message{}, err
	}
	if m != nil && m.Pinned == pin {
		return s.BroadcastUpdate(ctx, meta, id)
	}
	if pin {
		n, err := s.DB.PinCount(ctx, meta.ConversationID)
		if err != nil {
			return proto.Message{}, err
		}
		if n >= proto.MaxPins {
			return proto.Message{}, BadRequest("a chat can have %d pinned messages; unpin one first", proto.MaxPins)
		}
	}
	var by *int64
	if pin {
		by = &me.ID
	}
	if err := s.DB.SetPinned(ctx, id, by); err != nil {
		return proto.Message{}, err
	}
	if err := s.Announce(ctx, meta.ConversationID); err != nil {
		return proto.Message{}, err
	}
	return s.BroadcastUpdate(ctx, meta, id)
}

// DeleteMessage deletes for everyone, at any time.
func (s *Service) DeleteMessage(ctx context.Context, me db.User, id int64) (proto.Message, error) {
	meta, err := s.ownMessage(ctx, me, id)
	if err != nil {
		return proto.Message{}, err
	}
	if err := s.DB.DeleteMessage(ctx, id); err != nil {
		return proto.Message{}, err
	}
	files, err := s.DB.TakeMessageFiles(ctx, id)
	if err != nil {
		return proto.Message{}, err
	}
	s.DeleteFiles(files)
	return s.BroadcastUpdate(ctx, meta, id)
}

// MarkRead records how far me has read and tells every member: my other
// devices clear unread, everyone else gets a read receipt.
func (s *Service) MarkRead(ctx context.Context, me db.User, conversationID, upTo int64) error {
	if _, err := s.Membership(ctx, me, conversationID); err != nil {
		return err
	}
	last, err := s.DB.MarkRead(ctx, conversationID, me.ID, upTo)
	if err != nil || last == nil {
		return err
	}
	// My other devices always hear it; others only when both share receipts.
	audience, err := s.DB.ReceiptAudience(ctx, conversationID, me.ID)
	if err != nil {
		return err
	}
	s.sendAll(append(audience, me.ID), proto.EvRead(conversationID, me.Username, *last))
	return nil
}

func (s *Service) Typing(ctx context.Context, me db.User, conversationID int64) error {
	members, err := s.CanWrite(ctx, me, conversationID)
	if err != nil {
		return err
	}
	ev := proto.EvTyping(conversationID, me.Username)
	for _, m := range members {
		if m != me.ID {
			s.Hub.Send(m, ev)
		}
	}
	return nil
}

// validEmoji: a single emoji (including joined ones such as families or flags), not text.
func validEmoji(emoji string) bool {
	n := utf8.RuneCountInString(emoji)
	if n < 1 || n > 10 || len(emoji) > 40 {
		return false
	}
	ascii := true
	for _, r := range emoji {
		if r >= 128 {
			ascii = false
		}
		if unicode.IsLetter(r) || unicode.IsNumber(r) || unicode.IsSpace(r) || unicode.IsControl(r) {
			return false
		}
	}
	return !ascii
}

// React sets your reaction. Reacting with the emoji you already used removes
// it; a different one replaces it. Everyone in the chat sees the change.
func (s *Service) React(ctx context.Context, me db.User, id int64, emoji *string) (proto.Message, error) {
	meta, err := s.writableMessage(ctx, me, id)
	if err != nil {
		return proto.Message{}, err
	}
	current, err := s.DB.ReactionOf(ctx, id, me.ID)
	if err != nil {
		return proto.Message{}, err
	}
	if emoji != nil {
		e := strings.TrimSpace(*emoji)
		if current == nil || *current != e {
			if !validEmoji(e) {
				return proto.Message{}, BadRequest("react with a single emoji")
			}
			if err := s.DB.SetReaction(ctx, id, me.ID, e); err != nil {
				return proto.Message{}, err
			}
			return s.BroadcastUpdate(ctx, meta, id)
		}
	}
	if err := s.DB.RemoveReaction(ctx, id, me.ID); err != nil {
		return proto.Message{}, err
	}
	return s.BroadcastUpdate(ctx, meta, id)
}

// Preview: the first line of text, shortened for a notification.
func Preview(text string) string {
	line, _, _ := strings.Cut(text, "\n")
	line = strings.TrimSpace(line)
	if utf8.RuneCountInString(line) > 120 {
		r := []rune(line)
		return string(r[:117]) + "..."
	}
	return line
}

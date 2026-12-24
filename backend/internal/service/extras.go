package service

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"kept/internal/db"
	"kept/internal/proto"
)

// ---------- polls and shared lists ----------
//
// Polls (people vote) and shared lists (people add items and tick them off),
// each carried by a message in the chat.

func cleanPollText(text string, max int, what string) (string, error) {
	t := strings.TrimSpace(text)
	// Sealed text is longer than the words in it; the device checks those.
	if strings.HasPrefix(t, proto.SealedPrefix) {
		max = 8_000
	}
	if t == "" {
		return "", BadRequest("%s is empty", what)
	}
	if utf8.RuneCountInString(t) > max {
		return "", BadRequest("%s is longer than %d characters", what, max)
	}
	return t, nil
}

func (s *Service) CreatePoll(ctx context.Context, me db.User, conversationID int64, req proto.NewPoll) (proto.Message, error) {
	if req.Kind != proto.PollKindPoll && req.Kind != proto.PollKindList {
		return proto.Message{}, BadRequest("a poll is a poll or a list")
	}
	question, err := cleanPollText(req.Question, proto.MaxQuestionChars, "the question")
	if err != nil {
		return proto.Message{}, err
	}
	var items []string
	for _, t := range req.Items {
		if strings.TrimSpace(t) == "" {
			continue
		}
		item, err := cleanPollText(t, proto.MaxItemChars, "an item")
		if err != nil {
			return proto.Message{}, err
		}
		items = append(items, item)
	}
	if req.Kind == proto.PollKindPoll && (len(items) < 2 || len(items) > proto.MaxPollOptions) {
		return proto.Message{}, BadRequest("a poll needs 2 to %d options", proto.MaxPollOptions)
	}
	if req.Kind == proto.PollKindList && len(items) > proto.MaxListItems {
		return proto.Message{}, BadRequest("a list holds at most %d items", proto.MaxListItems)
	}
	members, err := s.CanWrite(ctx, me, conversationID)
	if err != nil {
		return proto.Message{}, err
	}
	if err := s.CheckAllSealed(ctx, conversationID, append([]string{question}, items...)); err != nil {
		return proto.Message{}, err
	}
	m, err := s.DB.InsertPollMessage(ctx, conversationID, me, question, req.Kind, req.Kind == proto.PollKindPoll && req.Multiple, items)
	if err != nil {
		return proto.Message{}, err
	}
	s.sendAll(members, proto.EvMessage(m))
	s.NotifyMembers(ctx, me, members, m, nil)
	return m, nil
}

// writablePoll: the poll exists, its message is not deleted, and me may write in its chat.
func (s *Service) writablePoll(ctx context.Context, me db.User, meta *db.PollMeta) (db.PollMeta, error) {
	notFound := NotFound("no such poll or list")
	if meta == nil {
		return db.PollMeta{}, notFound
	}
	if _, err := s.CanWrite(ctx, me, meta.ConversationID); err != nil {
		if IsNotFound(err) {
			return db.PollMeta{}, notFound
		}
		return db.PollMeta{}, err
	}
	return *meta, nil
}

func (s *Service) pollUpdated(ctx context.Context, meta db.PollMeta) (proto.Message, error) {
	mm, err := s.DB.MessageMeta(ctx, meta.MessageID)
	if err != nil {
		return proto.Message{}, err
	}
	if mm == nil {
		return proto.Message{}, NotFound("no such message")
	}
	return s.BroadcastUpdate(ctx, *mm, meta.MessageID)
}

func (s *Service) pollFor(ctx context.Context, me db.User, pollID int64) (db.PollMeta, error) {
	meta, err := s.DB.PollMeta(ctx, pollID)
	if err != nil {
		return db.PollMeta{}, err
	}
	return s.writablePoll(ctx, me, meta)
}

func (s *Service) Vote(ctx context.Context, me db.User, pollID int64, items []int64) (proto.Message, error) {
	meta, err := s.pollFor(ctx, me, pollID)
	if err != nil {
		return proto.Message{}, err
	}
	if meta.Kind != proto.PollKindPoll {
		return proto.Message{}, BadRequest("lists have no votes")
	}
	if meta.Closed {
		return proto.Message{}, Forbidden("this poll is closed")
	}
	items = slices.Clone(items)
	slices.Sort(items)
	items = slices.Compact(items)
	if items == nil {
		items = []int64{}
	}
	if !meta.Multiple && len(items) > 1 {
		return proto.Message{}, BadRequest("pick one option")
	}
	ok, err := s.DB.SetVotes(ctx, pollID, me.ID, items)
	if err != nil {
		return proto.Message{}, err
	}
	if !ok {
		return proto.Message{}, BadRequest("that option is not in this poll")
	}
	return s.pollUpdated(ctx, meta)
}

func (s *Service) ClosePoll(ctx context.Context, me db.User, pollID int64) (proto.Message, error) {
	meta, err := s.pollFor(ctx, me, pollID)
	if err != nil {
		return proto.Message{}, err
	}
	if meta.CreatorID != me.ID {
		return proto.Message{}, Forbidden("only whoever asked can close the poll")
	}
	if err := s.DB.ClosePoll(ctx, pollID); err != nil {
		return proto.Message{}, err
	}
	return s.pollUpdated(ctx, meta)
}

func (s *Service) AddItem(ctx context.Context, me db.User, pollID int64, text string) (proto.Message, error) {
	meta, err := s.pollFor(ctx, me, pollID)
	if err != nil {
		return proto.Message{}, err
	}
	if meta.Kind != proto.PollKindList {
		return proto.Message{}, BadRequest("items can be added to lists only")
	}
	if meta.Items >= proto.MaxListItems {
		return proto.Message{}, BadRequest("a list holds at most %d items", proto.MaxListItems)
	}
	item, err := cleanPollText(text, proto.MaxItemChars, "the item")
	if err != nil {
		return proto.Message{}, err
	}
	if err := s.CheckSealed(ctx, meta.ConversationID, item, false); err != nil {
		return proto.Message{}, err
	}
	if err := s.DB.AddPollItem(ctx, pollID, me.ID, item); err != nil {
		return proto.Message{}, err
	}
	return s.pollUpdated(ctx, meta)
}

// SetDone ticks a list item off, or back on. Anyone in the chat may.
func (s *Service) SetDone(ctx context.Context, me db.User, itemID int64, done bool) (proto.Message, error) {
	pm, _, err := s.DB.PollOfItem(ctx, itemID)
	if err != nil {
		return proto.Message{}, err
	}
	meta, err := s.writablePoll(ctx, me, pm)
	if err != nil {
		return proto.Message{}, err
	}
	if meta.Kind != proto.PollKindList {
		return proto.Message{}, BadRequest("only list items can be ticked")
	}
	var by *int64
	if done {
		by = &me.ID
	}
	if err := s.DB.SetItemDone(ctx, itemID, by); err != nil {
		return proto.Message{}, err
	}
	return s.pollUpdated(ctx, meta)
}

// RemoveItem: whoever added an item, or started the list, may remove it.
func (s *Service) RemoveItem(ctx context.Context, me db.User, itemID int64) (proto.Message, error) {
	pm, addedBy, err := s.DB.PollOfItem(ctx, itemID)
	if err != nil {
		return proto.Message{}, err
	}
	meta, err := s.writablePoll(ctx, me, pm)
	if err != nil {
		return proto.Message{}, err
	}
	if meta.Kind != proto.PollKindList {
		return proto.Message{}, BadRequest("poll options cannot be removed")
	}
	if (addedBy == nil || *addedBy != me.ID) && meta.CreatorID != me.ID {
		return proto.Message{}, Forbidden("only whoever added it, or started the list, can remove it")
	}
	if err := s.DB.RemovePollItem(ctx, itemID); err != nil {
		return proto.Message{}, err
	}
	return s.pollUpdated(ctx, meta)
}

// ---------- send later ----------
//
// Messages written now and delivered at a chosen time, even if the writer is
// offline then. Only the writer sees them until they go out.

const (
	minAheadMs     = 30_000
	maxAheadMs     = 366 * 24 * 3600 * 1000
	scheduledBatch = 100
)

func checkSendTime(sendAt int64) error {
	now := db.NowMillis()
	if sendAt < now+minAheadMs {
		return BadRequest("pick a time at least a minute from now")
	}
	if sendAt > now+maxAheadMs {
		return BadRequest("messages can be scheduled up to a year ahead")
	}
	return nil
}

// scheduledChanged: my other devices refresh their list of waiting messages.
func (s *Service) scheduledChanged(me, conversationID int64) {
	s.Hub.Send(me, proto.EvScheduledChanged(conversationID))
}

func (s *Service) Scheduled(ctx context.Context, me db.User, conversationID int64) ([]proto.ScheduledMessage, error) {
	if _, err := s.Membership(ctx, me, conversationID); err != nil {
		return nil, err
	}
	return s.DB.ScheduledIn(ctx, me.ID, conversationID)
}

func (s *Service) Schedule(ctx context.Context, me db.User, conversationID int64, req proto.ScheduleRequest) ([]proto.ScheduledMessage, error) {
	if err := CheckBody(req.Body, false); err != nil {
		return nil, err
	}
	if err := checkSendTime(req.SendAt); err != nil {
		return nil, err
	}
	if _, err := s.CanWrite(ctx, me, conversationID); err != nil {
		return nil, err
	}
	if err := s.CheckSealed(ctx, conversationID, req.Body, false); err != nil {
		return nil, err
	}
	if req.ReplyTo != nil {
		q, err := s.DB.MessageMeta(ctx, *req.ReplyTo)
		if err != nil {
			return nil, err
		}
		if q == nil || q.ConversationID != conversationID {
			return nil, BadRequest("you can only reply to a message in this conversation")
		}
	}
	n, err := s.DB.ScheduledCount(ctx, me.ID)
	if err != nil {
		return nil, err
	}
	if n >= proto.MaxScheduled {
		return nil, BadRequest("you can have %d messages waiting; send or cancel some first", proto.MaxScheduled)
	}
	if _, err := s.DB.InsertScheduled(ctx, conversationID, me.ID, req.Body, req.ReplyTo, req.SendAt); err != nil {
		return nil, err
	}
	s.scheduledChanged(me.ID, conversationID)
	return s.Scheduled(ctx, me, conversationID)
}

func errScheduledGone() error { return NotFound("that message was already sent or cancelled") }

func (s *Service) Reschedule(ctx context.Context, me db.User, id, sendAt int64) ([]proto.ScheduledMessage, error) {
	if err := checkSendTime(sendAt); err != nil {
		return nil, err
	}
	conv, err := s.DB.Reschedule(ctx, id, me.ID, sendAt)
	if err != nil {
		return nil, err
	}
	if conv == nil {
		return nil, errScheduledGone()
	}
	s.scheduledChanged(me.ID, *conv)
	return s.Scheduled(ctx, me, *conv)
}

func (s *Service) CancelScheduled(ctx context.Context, me db.User, id int64) error {
	taken, err := s.DB.TakeScheduled(ctx, id, me.ID)
	if err != nil {
		return err
	}
	if taken == nil {
		return errScheduledGone()
	}
	s.scheduledChanged(me.ID, taken.ConversationID)
	return nil
}

func (s *Service) SendScheduledNow(ctx context.Context, me db.User, id int64) error {
	taken, err := s.DB.TakeScheduled(ctx, id, me.ID)
	if err != nil {
		return err
	}
	if taken == nil {
		return errScheduledGone()
	}
	s.scheduledChanged(me.ID, taken.ConversationID)
	return s.sendDue(ctx, me, *taken)
}

func (s *Service) sendDue(ctx context.Context, sender db.User, due db.DueMessage) error {
	// The quoted message may have been deleted or faded meanwhile.
	var replyTo *int64
	if due.ReplyTo != nil {
		q, err := s.DB.MessageMeta(ctx, *due.ReplyTo)
		if err != nil {
			return err
		}
		if q != nil && q.ConversationID == due.ConversationID && !q.Deleted {
			replyTo = due.ReplyTo
		}
	}
	// Sealed when it was written; the chat may have new keys since.
	_, err := s.Deliver(ctx, sender, due.ConversationID, Outgoing{Body: due.Body, ReplyTo: replyTo, AnyEpoch: true})
	return err
}

// SweepScheduled sends every message whose time has come. One that cannot
// go out (the writer left the group, or is no longer a contact) is dropped,
// and the writer is told.
func (s *Service) SweepScheduled(ctx context.Context) error {
	for {
		due, err := s.DB.TakeDue(ctx, scheduledBatch)
		if err != nil {
			return err
		}
		for _, m := range due {
			sender, err := s.DB.UserByID(ctx, m.SenderID)
			if err != nil {
				return err
			}
			if sender == nil {
				continue
			}
			if suspended, err := s.DB.IsSuspended(ctx, sender.ID); err != nil {
				return err
			} else if suspended {
				continue
			}
			s.scheduledChanged(sender.ID, m.ConversationID)
			if err := s.sendDue(ctx, *sender, m); err != nil {
				s.Log.Info("scheduled message not sent", "id", m.ID, "err", err)
				s.Notify([]int64{sender.ID}, Notification{
					Title: "A scheduled message was not sent",
					Body:  "Open the chat to see it and send it again.",
					Tag:   fmt.Sprintf("scheduled-%d", m.ID),
					URL:   fmt.Sprintf("/?c=%d", m.ConversationID),
				})
			}
		}
		if len(due) < scheduledBatch {
			return nil
		}
	}
}

// ---------- places ----------
//
// A place sent once, or a live location that moves for 15 minutes, an hour
// or 8 hours (while Kept is open on the phone).

var liveChoices = []uint32{15, 60, 480}

const (
	// Position updates allowed per live location in a window.
	locationMoves       = 20
	locationMovesWindow = time.Minute
)

func (s *Service) ShareLocation(ctx context.Context, me db.User, conversationID int64, req proto.ShareLocation) (proto.Message, error) {
	if req.LiveMinutes != nil && !slices.Contains(liveChoices, *req.LiveMinutes) {
		return proto.Message{}, BadRequest("live sharing lasts 15 minutes, an hour or 8 hours")
	}
	members, err := s.CanWrite(ctx, me, conversationID)
	if err != nil {
		return proto.Message{}, err
	}
	// Where it is travels sealed; the server never learns the place.
	if err := s.CheckSealed(ctx, conversationID, req.Body, false); err != nil {
		return proto.Message{}, err
	}
	if err := CheckBody(req.Body, false); err != nil {
		return proto.Message{}, err
	}
	m, err := s.DB.InsertLocationMessage(ctx, conversationID, me, req.Body, req.LiveMinutes)
	if err != nil {
		return proto.Message{}, err
	}
	if m == nil {
		return proto.Message{}, NotFound("no such conversation")
	}
	s.sendAll(members, proto.EvMessage(*m))
	s.NotifyMembers(ctx, me, members, *m, nil)
	return *m, nil
}

// myLocation: the sender's own place, still in a chat they can write in.
func (s *Service) myLocation(ctx context.Context, me db.User, messageID int64) (db.MessageMeta, error) {
	meta, err := s.DB.MessageMeta(ctx, messageID)
	if err != nil {
		return db.MessageMeta{}, err
	}
	if meta == nil || meta.SenderID != me.ID || meta.Deleted {
		return db.MessageMeta{}, NotFound("no such location")
	}
	if _, err := s.CanWrite(ctx, me, meta.ConversationID); err != nil {
		return db.MessageMeta{}, err
	}
	return *meta, nil
}

func (s *Service) MoveLocation(ctx context.Context, me db.User, messageID int64, req proto.MoveLocation) (proto.Message, error) {
	meta, err := s.myLocation(ctx, me, messageID)
	if err != nil {
		return proto.Message{}, err
	}
	if err := s.CheckSealed(ctx, meta.ConversationID, req.Body, false); err != nil {
		return proto.Message{}, err
	}
	if err := CheckBody(req.Body, false); err != nil {
		return proto.Message{}, err
	}
	key := "location:" + itoa(messageID)
	if s.Limiter.IsLimited(key, locationMoves, locationMovesWindow) {
		return proto.Message{}, ErrTooManyRequests
	}
	s.Limiter.Record(key)
	live, err := s.DB.MoveLocation(ctx, messageID, req.Body)
	if err != nil {
		return proto.Message{}, err
	}
	if !live {
		return proto.Message{}, Forbidden("live sharing has ended")
	}
	return s.BroadcastUpdate(ctx, meta, messageID)
}

func (s *Service) StopLocation(ctx context.Context, me db.User, messageID int64) (proto.Message, error) {
	meta, err := s.myLocation(ctx, me, messageID)
	if err != nil {
		return proto.Message{}, err
	}
	if _, err := s.DB.StopLocation(ctx, messageID); err != nil {
		return proto.Message{}, err
	}
	return s.BroadcastUpdate(ctx, meta, messageID)
}

// Map tiles are OpenStreetMap's, fetched through this server so OpenStreetMap
// never learns who looks at which place; they are cached a while.

const (
	tileTTL  = 7 * 24 * time.Hour
	maxTiles = 800 // about 20 MB of typical tiles
)

type tileKey struct {
	z    uint8
	x, y uint32
}

type cachedTile struct {
	data []byte
	at   time.Time
}

var (
	tilesMu    sync.Mutex
	tiles      = map[tileKey]cachedTile{}
	tileClient = &http.Client{Timeout: 10 * time.Second}
)

// Tile is one 256-pixel PNG map tile.
func Tile(ctx context.Context, z uint8, x, y uint32) ([]byte, error) {
	if z < 2 || z > 18 || x >= 1<<z || y >= 1<<z {
		return nil, NotFound("no such tile")
	}
	key := tileKey{z, x, y}
	tilesMu.Lock()
	if t, ok := tiles[key]; ok && time.Since(t.at) < tileTTL {
		tilesMu.Unlock()
		return t.data, nil
	}
	tilesMu.Unlock()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("https://tile.openstreetmap.org/%d/%d/%d.png", z, x, y), nil)
	// OpenStreetMap asks every app to name itself.
	req.Header.Set("User-Agent", "Kept/2.6 (+https://kept.marcelinokeyrouz.com)")
	res, err := tileClient.Do(req)
	if err != nil {
		return nil, Unavailable("the map is not available right now (%v)", err)
	}
	defer res.Body.Close()
	if res.StatusCode/100 != 2 {
		return nil, Unavailable("the map is not available right now (HTTP %d)", res.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, 2<<20))
	if err != nil {
		return nil, Unavailable("the map is not available right now (%v)", err)
	}
	tilesMu.Lock()
	defer tilesMu.Unlock()
	if len(tiles) >= maxTiles {
		// Drop the oldest tenth.
		keys := make([]tileKey, 0, len(tiles))
		for k := range tiles {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool { return tiles[keys[i]].at.Before(tiles[keys[j]].at) })
		for _, k := range keys[:maxTiles/10] {
			delete(tiles, k)
		}
	}
	tiles[key] = cachedTile{data, time.Now()}
	return data, nil
}

// ---------- keep or fade ----------
//
// A chat can let new messages fade after a chosen time; anyone in it can
// Keep a message, which puts it on the chat's shelf and stops it fading.
// Faded messages are deleted for real, files included.

const fadeBatch = 500

// SetFade: in a direct chat either person may change it; in a group, the owner.
func (s *Service) SetFade(ctx context.Context, me db.User, conversationID int64, seconds *int32) (proto.Conversation, error) {
	m, err := s.Membership(ctx, me, conversationID)
	if err != nil {
		return proto.Conversation{}, err
	}
	if m.Kind == proto.KindGroup && m.Role != proto.RoleOwner {
		return proto.Conversation{}, Forbidden("only the group owner can change fading")
	}
	if seconds != nil && !slices.Contains(proto.FadeChoices, *seconds) {
		return proto.Conversation{}, BadRequest("messages can fade after an hour, a day, a week or a month")
	}
	if err := s.DB.SetFade(ctx, conversationID, seconds, me.ID); err != nil {
		return proto.Conversation{}, err
	}
	if err := s.Announce(ctx, conversationID); err != nil {
		return proto.Conversation{}, err
	}
	return s.Summary(ctx, me, conversationID)
}

// Keep: anyone in the chat can keep any message (not a deleted one), or
// unkeep it; an unkept message fades on its original schedule again.
func (s *Service) Keep(ctx context.Context, me db.User, id int64, keep bool) (proto.Message, error) {
	notFound := NotFound("no such message")
	meta, err := s.DB.MessageMeta(ctx, id)
	if err != nil {
		return proto.Message{}, err
	}
	if meta == nil || meta.Deleted {
		return proto.Message{}, notFound
	}
	if _, err := s.Membership(ctx, me, meta.ConversationID); err != nil {
		return proto.Message{}, notFound
	}
	var by *int64
	if keep {
		by = &me.ID
	}
	if err := s.DB.SetKept(ctx, id, by); err != nil {
		return proto.Message{}, err
	}
	return s.BroadcastUpdate(ctx, *meta, id)
}

func (s *Service) Shelf(ctx context.Context, me db.User, conversationID int64) ([]proto.Message, error) {
	if _, err := s.Membership(ctx, me, conversationID); err != nil {
		return nil, err
	}
	return s.DB.KeptMessages(ctx, conversationID)
}

// SweepFaded deletes every message whose time is up, and tells the members of each chat.
func (s *Service) SweepFaded(ctx context.Context) error {
	for {
		faded, err := s.DB.TakeFaded(ctx, fadeBatch)
		if err != nil {
			return err
		}
		s.DeleteFiles(faded.Files)
		byChat := map[int64][]int64{}
		var order []int64
		for _, m := range faded.Messages {
			if _, seen := byChat[m.ConversationID]; !seen {
				order = append(order, m.ConversationID)
			}
			byChat[m.ConversationID] = append(byChat[m.ConversationID], m.ID)
		}
		for _, conv := range order {
			members, err := s.DB.MemberIDs(ctx, conv)
			if err != nil {
				return err
			}
			s.sendAll(members, proto.EvMessagesFaded(conv, byChat[conv]))
			// The last message in the list may have changed.
			if err := s.Announce(ctx, conv); err != nil {
				return err
			}
		}
		if len(faded.Messages) < fadeBatch {
			return nil
		}
	}
}

// ---------- search ----------

const (
	searchResults     = 30
	searchesPerMinute = 60
)

// ToTsquery turns what the user typed into a Postgres tsquery: every word
// must match, as a prefix ("hel" finds "hello"). Only letters and digits are
// kept, so the input cannot inject tsquery syntax.
func ToTsquery(input string) (string, bool) {
	words := strings.FieldsFunc(input, func(r rune) bool { return !(unicode.IsLetter(r) || unicode.IsNumber(r)) })
	if len(words) > 8 {
		words = words[:8]
	}
	letters := 0
	for i, w := range words {
		letters += utf8.RuneCountInString(w)
		words[i] = strings.ToLower(w) + ":*"
	}
	if letters < 2 {
		return "", false
	}
	return strings.Join(words, " & "), true
}

// Search: messages are sealed, so this finds only messages from before
// end-to-end encryption; the apps search on the device.
func (s *Service) Search(ctx context.Context, me db.User, query string, conversation, before *int64) ([]proto.Message, error) {
	ts, ok := ToTsquery(query)
	if !ok {
		return []proto.Message{}, nil
	}
	if !s.Limiter.Hit("search:"+itoa(me.ID), searchesPerMinute, time.Minute) {
		return nil, ErrTooManyRequests
	}
	return s.DB.SearchMessages(ctx, me.ID, ts, conversation, before, searchResults)
}

// ---------- reports ----------

const (
	reportsPerDay  = 20
	maxReportChars = 500
)

func (s *Service) IsAdmin(u db.User) bool { return s.Admins[strings.ToLower(u.Username)] }

func (s *Service) requireAdmin(u db.User) error {
	if !s.IsAdmin(u) {
		return Forbidden("only moderators can do that")
	}
	return nil
}

// Report files a report about a message or a person, optionally blocking
// them too. A message report keeps a copy of the message as evidence.
func (s *Service) Report(ctx context.Context, me db.User, req proto.ReportRequest) error {
	if !slices.Contains(proto.ReportReasons, req.Reason) {
		return BadRequest("unknown reason")
	}
	note := strings.TrimSpace(req.Note)
	if utf8.RuneCountInString(note) > maxReportChars {
		return BadRequest("keep the note under %d characters", maxReportChars)
	}
	if !s.Limiter.Hit("report:"+itoa(me.ID), reportsPerDay, 24*time.Hour) {
		return ErrTooManyRequests
	}
	var reported db.User
	var message *proto.Message
	switch {
	case req.MessageID != nil:
		notFound := NotFound("no such message")
		meta, err := s.DB.MessageMeta(ctx, *req.MessageID)
		if err != nil {
			return err
		}
		if meta == nil {
			return notFound
		}
		if _, err := s.Membership(ctx, me, meta.ConversationID); err != nil {
			return notFound
		}
		if meta.Deleted {
			return BadRequest("that message was deleted")
		}
		if meta.SenderID == me.ID {
			return BadRequest("you cannot report your own message")
		}
		if message, err = s.DB.Message(ctx, *req.MessageID); err != nil {
			return err
		}
		if message == nil {
			return notFound
		}
		// Sealed: the moderators see the text as the reporter's device opened it.
		if strings.HasPrefix(message.Body, proto.SealedPrefix) {
			quoted := ""
			if req.Quoted != nil {
				quoted = *req.Quoted
			}
			if r := []rune(quoted); len(r) > proto.MaxBodyChars {
				quoted = string(r[:proto.MaxBodyChars])
			}
			message.Body = "As the reporter's device opened it: " + quoted
		}
		sender, err := s.DB.UserByName(ctx, message.From)
		if err != nil {
			return err
		}
		if sender == nil {
			return notFound
		}
		reported = *sender
	case req.Username != nil:
		// Only someone you have dealt with; anything else looks the same.
		unknown := NotFound("you have nothing to report about that person")
		u, err := s.DB.UserByName(ctx, *req.Username)
		if err != nil {
			return err
		}
		if u == nil || u.ID == me.ID {
			return unknown
		}
		if related, err := s.DB.Related(ctx, me.ID, u.ID); err != nil {
			return err
		} else if !related {
			return unknown
		}
		reported = *u
	default:
		return BadRequest("say which message or person to report")
	}
	isNew, err := s.DB.InsertReport(ctx, me, reported, message, req.Reason, note)
	if err != nil {
		return err
	}
	if req.Block {
		if err := s.Block(ctx, me, reported.Username); err != nil {
			return err
		}
	}
	if isNew {
		s.Log.Info("report filed", "reporter", me.Username, "reported", reported.Username, "reason", req.Reason)
		var ids []int64
		for name := range s.Admins {
			if u, err := s.DB.UserByName(ctx, name); err == nil && u != nil {
				ids = append(ids, u.ID)
			}
		}
		s.Notify(ids, Notification{Title: "New report", Body: reported.Username + " was reported for " + req.Reason,
			Tag: "reports", URL: "/?panel=reports"})
	}
	return nil
}

func (s *Service) Reports(ctx context.Context, me db.User, status string) ([]proto.ReportView, error) {
	if err := s.requireAdmin(me); err != nil {
		return nil, err
	}
	var filter *string
	switch status {
	case "", "all":
	case "open", "dismissed", "actioned":
		filter = &status
	default:
		return nil, BadRequest("unknown status")
	}
	return s.DB.Reports(ctx, filter)
}

func (s *Service) ResolveReport(ctx context.Context, me db.User, id int64, action string) error {
	if err := s.requireAdmin(me); err != nil {
		return err
	}
	target, err := s.DB.ReportTarget(ctx, id)
	if err != nil {
		return err
	}
	if target == nil {
		return NotFound("no such report")
	}
	var status, resolution string
	switch action {
	case proto.ActionDismiss:
		status, resolution = "dismissed", "dismissed"
	case proto.ActionDeleteMessage:
		if target.MessageID == nil {
			return BadRequest("this report is not about a message that still exists")
		}
		meta, err := s.DB.MessageMeta(ctx, *target.MessageID)
		if err != nil {
			return err
		}
		if meta != nil && !meta.Deleted {
			if err := s.DB.DeleteMessage(ctx, *target.MessageID); err != nil {
				return err
			}
			files, err := s.DB.TakeMessageFiles(ctx, *target.MessageID)
			if err != nil {
				return err
			}
			s.DeleteFiles(files)
			if _, err := s.BroadcastUpdate(ctx, *meta, *target.MessageID); err != nil {
				return err
			}
		}
		status, resolution = "actioned", "message deleted"
	case proto.ActionSuspend:
		if target.ReportedUserID == nil {
			return BadRequest("that account no longer exists")
		}
		if err := s.DB.SuspendUser(ctx, *target.ReportedUserID); err != nil {
			return err
		}
		s.Hub.SignOut(*target.ReportedUserID, "")
		status, resolution = "actioned", "account suspended"
	default:
		return BadRequest("unknown action")
	}
	if err := s.DB.ResolveReport(ctx, id, status, resolution, me.Username); err != nil {
		return err
	}
	s.Log.Info("report resolved", "moderator", me.Username, "report", id, "resolution", resolution)
	return nil
}

func (s *Service) Unsuspend(ctx context.Context, me db.User, username string) error {
	if err := s.requireAdmin(me); err != nil {
		return err
	}
	u, err := s.DB.UserByName(ctx, username)
	if err != nil {
		return err
	}
	if u == nil {
		return NotFound("no such account")
	}
	if err := s.DB.UnsuspendUser(ctx, u.ID); err != nil {
		return err
	}
	s.Log.Info("account unsuspended", "moderator", me.Username, "username", u.Username)
	return nil
}

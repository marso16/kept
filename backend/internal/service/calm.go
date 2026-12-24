package service

import (
	"context"
	"fmt"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"kept/internal/db"
	"kept/internal/proto"
)

// Calm mode: quiet hours, pausing notifications, a break-through list, a
// summary of what arrived once it is no longer quiet, and an optional daily
// digest that replaces per-message notifications.

// Longest pause: a week.
const maxPauseMinutes = 7 * 24 * 60

// ParseHHMM reads "22:00" as minutes after midnight.
func ParseHHMM(s string) (int16, bool) {
	h, m, ok := strings.Cut(strings.TrimSpace(s), ":")
	if !ok {
		return 0, false
	}
	hh, err1 := strconv.Atoi(h)
	mm, err2 := strconv.Atoi(m)
	if err1 != nil || err2 != nil || hh < 0 || hh > 23 || mm < 0 || mm > 59 {
		return 0, false
	}
	return int16(hh*60 + mm), true
}

func FormatHHMM(minutes int16) string { return fmt.Sprintf("%02d:%02d", minutes/60, minutes%60) }

func location(name string) *time.Location {
	if loc, err := time.LoadLocation(name); err == nil {
		return loc
	}
	return time.UTC
}

func validTimezone(name string) bool {
	_, err := time.LoadLocation(name)
	return err == nil && name != "" && name != "Local"
}

// IsQuiet: paused, or inside quiet hours in the user's own timezone. Hours
// may wrap past midnight (22:00 to 07:00).
func IsQuiet(q db.QuietRow, nowMs int64) bool {
	if q.QuietUntil != nil && *q.QuietUntil > nowMs {
		return true
	}
	if !q.QuietEnabled || q.QuietStart == q.QuietEnd {
		return false
	}
	local := time.UnixMilli(nowMs).In(location(q.Timezone))
	minute := int16(local.Hour()*60 + local.Minute())
	if q.QuietStart < q.QuietEnd {
		return q.QuietStart <= minute && minute < q.QuietEnd
	}
	return minute >= q.QuietStart || minute < q.QuietEnd
}

// DigestDue: when today's digest is due (Unix ms), if it has not been sent since.
func DigestDue(q db.QuietRow, nowMs int64) (int64, bool) {
	if !q.DigestEnabled {
		return 0, false
	}
	loc := location(q.Timezone)
	now := time.UnixMilli(nowMs).In(loc)
	moment := digestMoment(now.Year(), now.Month(), now.Day(), int(q.DigestTime), loc).UnixMilli()
	if nowMs >= moment && (q.DigestSentAt == nil || *q.DigestSentAt < moment) {
		return moment, true
	}
	return 0, false
}

// digestMoment is the first moment the clock shows that time that day. On a
// clock change the time may not exist; then it is due an hour later.
func digestMoment(y int, mo time.Month, d, minutes int, loc *time.Location) time.Time {
	h, m := minutes/60, minutes%60
	t := time.Date(y, mo, d, h, m, 0, 0, loc)
	if t.Hour() != h || t.Minute() != m {
		// Skipped by the clock: an hour later.
		return time.Date(y, mo, d, h+1, m, 0, 0, loc)
	}
	// Shown twice (the clock went back): the earlier one.
	if earlier := t.Add(-time.Hour); earlier.Hour() == h && earlier.Minute() == m && earlier.Day() == d {
		return earlier
	}
	return t
}

func (s *Service) CalmSettings(ctx context.Context, me db.User) (proto.CalmSettings, error) {
	q, err := s.DB.QuietSettings(ctx, me.ID)
	if err != nil {
		return proto.CalmSettings{}, err
	}
	names, err := s.DB.BreakThroughNames(ctx, me.ID)
	if err != nil {
		return proto.CalmSettings{}, err
	}
	now := db.NowMillis()
	var paused *int64
	if q.QuietUntil != nil && *q.QuietUntil > now {
		paused = q.QuietUntil
	}
	return proto.CalmSettings{
		QuietEnabled:         q.QuietEnabled,
		QuietStart:           FormatHHMM(q.QuietStart),
		QuietEnd:             FormatHHMM(q.QuietEnd),
		Timezone:             q.Timezone,
		PausedUntil:          paused,
		QuietNow:             IsQuiet(q, now),
		BreakThrough:         names,
		DigestEnabled:        q.DigestEnabled,
		DigestTime:           FormatHHMM(q.DigestTime),
		MentionsBreakThrough: q.MentionsBreakThrough,
	}, nil
}

func (s *Service) SetDigest(ctx context.Context, me db.User, d proto.DigestSettings) (proto.CalmSettings, error) {
	t, ok := ParseHHMM(d.Time)
	if !ok {
		return proto.CalmSettings{}, BadRequest("times look like 18:00")
	}
	tz := d.Timezone
	if tz != nil && *tz == "" {
		tz = nil
	}
	if tz != nil && !validTimezone(*tz) {
		return proto.CalmSettings{}, BadRequest("unknown timezone")
	}
	if err := s.DB.SetDigest(ctx, me.ID, d.Enabled, t, tz); err != nil {
		return proto.CalmSettings{}, err
	}
	return s.CalmSettings(ctx, me)
}

func (s *Service) SetMentions(ctx context.Context, me db.User, on bool) (proto.CalmSettings, error) {
	if err := s.DB.SetMentionsBreakThrough(ctx, me.ID, on); err != nil {
		return proto.CalmSettings{}, err
	}
	return s.CalmSettings(ctx, me)
}

func (s *Service) SetQuietHours(ctx context.Context, me db.User, h proto.QuietHours) (proto.CalmSettings, error) {
	start, ok1 := ParseHHMM(h.Start)
	end, ok2 := ParseHHMM(h.End)
	if !ok1 || !ok2 {
		return proto.CalmSettings{}, BadRequest("times look like 22:00")
	}
	if !validTimezone(h.Timezone) {
		return proto.CalmSettings{}, BadRequest("unknown timezone")
	}
	if err := s.DB.SetQuietHours(ctx, me.ID, h.Enabled, start, end, h.Timezone); err != nil {
		return proto.CalmSettings{}, err
	}
	return s.CalmSettings(ctx, me)
}

// Pause pauses notifications for minutes; 0 resumes them.
func (s *Service) Pause(ctx context.Context, me db.User, minutes int64) (proto.CalmSettings, error) {
	var until *int64
	if minutes > 0 {
		u := db.NowMillis() + min(minutes, maxPauseMinutes)*60_000
		until = &u
	}
	if err := s.DB.SetQuietUntil(ctx, me.ID, until); err != nil {
		return proto.CalmSettings{}, err
	}
	return s.CalmSettings(ctx, me)
}

// SetBreakThrough lets a contact notify you while it is quiet (or stops it).
func (s *Service) SetBreakThrough(ctx context.Context, me db.User, username string, on bool) (proto.CalmSettings, error) {
	notContact := Forbidden("%s is not one of your contacts", username)
	other, err := s.DB.UserByName(ctx, username)
	if err != nil {
		return proto.CalmSettings{}, err
	}
	if other == nil {
		return proto.CalmSettings{}, notContact
	}
	if on {
		if ok, err := s.DB.AreContacts(ctx, me.ID, other.ID); err != nil {
			return proto.CalmSettings{}, err
		} else if !ok {
			return proto.CalmSettings{}, notContact
		}
	}
	if err := s.DB.SetBreakThrough(ctx, me.ID, other.ID, on); err != nil {
		return proto.CalmSettings{}, err
	}
	return s.CalmSettings(ctx, me)
}

// SetReceipts: read receipts are reciprocal, so changing them changes what
// others see: every conversation the user is in refreshes for its members.
func (s *Service) SetReceipts(ctx context.Context, me db.User, show bool) error {
	if err := s.DB.SetReadReceipts(ctx, me.ID, show); err != nil {
		return err
	}
	ids, err := s.DB.ConversationIDs(ctx, me.ID)
	if err != nil {
		return err
	}
	for _, id := range ids {
		if err := s.Announce(ctx, id); err != nil {
			return err
		}
	}
	return nil
}

// What a notification is for: digests hold messages, never calls.
type Ping int

const (
	PingMessage Ping = iota
	PingCall
)

// FilterPush returns, of recipients, those to notify now. The others are
// quiet (or waiting for their digest): their notification is held back and
// counted for the summary. mentioned may break through quiet, for those who
// allow it (messages only).
func (s *Service) FilterPush(ctx context.Context, recipients []int64, sender, conversationID int64, ping Ping, mentioned []int64) []int64 {
	rows, err := s.DB.QuietFor(ctx, recipients, sender)
	if err != nil {
		s.Log.Warn("loading quiet settings", "err", err)
		return recipients
	}
	now := db.NowMillis()
	var notifyNow []int64
	for _, q := range rows {
		held := IsQuiet(q, now)
		mention := false
		if ping == PingMessage {
			held = held || q.DigestEnabled
			mention = q.MentionsBreakThrough && slices.Contains(mentioned, q.UserID)
		}
		if q.BreaksThrough || mention || !held {
			notifyNow = append(notifyNow, q.UserID)
		} else if err := s.DB.RecordMissed(ctx, q.UserID, conversationID); err != nil {
			s.Log.Warn("holding back a notification", "err", err)
		}
	}
	return notifyNow
}

// QuietNow: whether a user is quiet now (for notifications other than messages).
func (s *Service) QuietNow(ctx context.Context, userID int64) bool {
	q, err := s.DB.QuietSettings(ctx, userID)
	return err == nil && IsQuiet(q, db.NowMillis())
}

// SendSummaries: for users no longer quiet, one notification summing up
// what they missed. With the digest on, that waits for the digest time.
func (s *Service) SendSummaries(ctx context.Context) {
	users, err := s.DB.UsersWithMissed(ctx)
	if err != nil {
		s.Log.Warn("loading quiet summaries", "err", err)
		return
	}
	now := db.NowMillis()
	for _, userID := range users {
		q, err := s.DB.QuietSettings(ctx, userID)
		if err != nil || IsQuiet(q, now) {
			continue
		}
		digest := q.DigestEnabled
		if _, due := DigestDue(q, now); digest && !due {
			continue
		}
		counts, err := s.DB.TakeMissed(ctx, userID)
		if err != nil {
			continue
		}
		var messages int32
		for _, c := range counts {
			messages += c.Messages
		}
		if messages == 0 {
			continue
		}
		chats := len(counts)
		body := fmt.Sprintf("%d %s in %d %s", messages, plural(int(messages), "message", "messages"), chats, plural(chats, "chat", "chats"))
		// Busiest chats first, by name.
		sort.SliceStable(counts, func(i, j int) bool { return counts[i].Messages > counts[j].Messages })
		ids := make([]int64, len(counts))
		for i, c := range counts {
			ids[i] = c.ConversationID
		}
		if names, err := s.DB.ChatNames(ctx, userID, ids); err == nil {
			var named []string
			for _, id := range ids {
				if n, ok := names[id]; ok && len(named) < 4 {
					named = append(named, n)
				}
			}
			if len(named) > 0 {
				body += ": " + strings.Join(named, ", ")
				if chats > len(named) {
					body += " and more"
				}
			}
		}
		if digest {
			if err := s.DB.MarkDigestSent(ctx, userID); err != nil {
				s.Log.Warn("marking the digest sent", "err", err)
			}
		}
		title := "While you were quiet"
		if digest {
			title = "Your daily digest"
		}
		s.Notify([]int64{userID}, Notification{Title: title, Body: body, Tag: "quiet-summary", URL: "/"})
	}
}

func plural(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}

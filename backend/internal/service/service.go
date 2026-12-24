// Package service is Kept's logic: who may do what, and what happens when
// they do. Handlers call it; it uses the database, the live connections,
// file storage and notifications.
package service

import (
	"log/slog"
	"strings"

	"kept/internal/db"
	"kept/internal/hub"
)

type Service struct {
	DB      *db.DB
	Hub     *hub.Hub
	Limiter *Limiter
	// File storage; nil switches attachments off.
	Storage *Storage
	// Web push; nil switches browser notifications off.
	Push *WebPush
	// Android app notifications; nil switches them off.
	FCM *FCM
	// Lowercase usernames allowed to review reports (ADMIN_USERS).
	Admins map[string]bool
	// Signs short-lived file links.
	Links *LinkSigner
	// Single-use tickets for browser WebSockets.
	Tickets *Tickets
	// Computers waiting to be signed in from a phone.
	DeviceLinks *DeviceLinks
	// One-to-one calls in progress.
	Calls *Calls
	// Group calls in progress, by conversation.
	GroupCalls *GroupCalls
	// STUN/TURN servers handed to browsers for calls.
	Ice IceConfig
	Log *slog.Logger
}

// New sets up the in-memory parts; storage, push, FCM and ICE are set by the caller.
func New(d *db.DB, admins map[string]bool, log *slog.Logger) *Service {
	if admins == nil {
		admins = map[string]bool{}
	}
	return &Service{
		DB:          d,
		Hub:         hub.New(),
		Limiter:     NewLimiter(),
		Admins:      admins,
		Links:       NewLinkSigner(),
		Tickets:     NewTickets(),
		DeviceLinks: NewDeviceLinks(),
		Calls:       NewCalls(),
		GroupCalls:  NewGroupCalls(),
		Log:         log,
	}
}

// ParseAdmins reads ADMIN_USERS: comma-separated usernames.
func ParseAdmins(list string) map[string]bool {
	out := map[string]bool{}
	for _, name := range strings.Split(list, ",") {
		if n := strings.ToLower(strings.TrimSpace(name)); n != "" {
			out[n] = true
		}
	}
	return out
}

// Auth is a signed-in device: its account and session.
type Auth struct {
	User      db.User
	TokenHash string
}

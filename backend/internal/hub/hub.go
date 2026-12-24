// Package hub keeps every live connection, so events reach a user on all of
// their devices at once.
package hub

import (
	"sync"
	"sync/atomic"

	"kept/internal/proto"
)

// Buffer is how many events wait for a slow connection; past it, events
// for that connection are dropped (it catches up when it reconnects).
const Buffer = 1024

type connection struct {
	id uint64
	// The session (device) this connection signed in with.
	session string
	out     chan proto.ServerEvent
}

type Hub struct {
	next  atomic.Uint64
	mu    sync.Mutex
	conns map[int64][]*connection
}

func New() *Hub { return &Hub{conns: map[int64][]*connection{}} }

// Register adds a connection; it returns the connection's id, the channel
// its events arrive on, and whether it is the user's first live connection.
func (h *Hub) Register(userID int64, session string) (uint64, <-chan proto.ServerEvent, bool) {
	c := &connection{id: h.next.Add(1), session: session, out: make(chan proto.ServerEvent, Buffer)}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.conns[userID] = append(h.conns[userID], c)
	return c.id, c.out, len(h.conns[userID]) == 1
}

// Unregister removes a connection; it returns whether it was the user's last.
func (h *Hub) Unregister(userID int64, connID uint64) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	list := h.conns[userID]
	if list == nil {
		return false
	}
	kept := list[:0]
	for _, c := range list {
		if c.id != connID {
			kept = append(kept, c)
		}
	}
	if len(kept) == 0 {
		delete(h.conns, userID)
		return true
	}
	h.conns[userID] = kept
	return false
}

func (h *Hub) IsOnline(userID int64) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	_, ok := h.conns[userID]
	return ok
}

// Send gives the event to every connection of the user.
func (h *Hub) Send(userID int64, ev proto.ServerEvent) {
	h.each(userID, func(*connection) bool { return true }, ev)
}

// SignOutSession tells one device (session) it was signed out.
func (h *Hub) SignOutSession(userID int64, session string) {
	h.each(userID, func(c *connection) bool { return c.session == session }, proto.EvSignedOut())
}

// SignOut tells the user's connections, except those of session keep (may
// be empty), that they were signed out.
func (h *Hub) SignOut(userID int64, keep string) {
	h.each(userID, func(c *connection) bool { return keep == "" || c.session != keep }, proto.EvSignedOut())
}

func (h *Hub) each(userID int64, pick func(*connection) bool, ev proto.ServerEvent) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, c := range h.conns[userID] {
		if !pick(c) {
			continue
		}
		select {
		case c.out <- ev:
		default: // Too far behind; it resynchronises on reconnect.
		}
	}
}

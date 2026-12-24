package service

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"sync"
	"time"

	"kept/internal/db"
	"kept/internal/proto"
)

// One-to-one voice and video calls. Sound and video go directly between the
// two devices (WebRTC); the server only passes the setup messages along,
// knows who is in a call (for "busy" and the ring timeout), and hands out the
// STUN/TURN servers devices use to find a route to each other.

const (
	// How long a call rings before it counts as missed.
	ringTime = 45 * time.Second
	// A dropped connection gets this long to come back before its call ends.
	reconnectTime     = 15 * time.Second
	callsPerHour      = 30
	maxSDPBytes       = 32 * 1024
	maxCandidateBytes = 4 * 1024
	// TURN credentials are valid this long.
	turnTTLSecs = 12 * 3600
)

// IceConfig: STUN and TURN servers, from STUN_URLS, TURN_URLS and TURN_SECRET.
type IceConfig struct {
	stun, turn []string
	// coturn's static-auth-secret, for short-lived credentials.
	turnSecret string
}

func urlList(name, fallback string) []string {
	v, set := os.LookupEnv(name)
	if !set {
		v = fallback
	}
	var out []string
	for _, u := range strings.Split(v, ",") {
		if u = strings.TrimSpace(u); u != "" {
			out = append(out, u)
		}
	}
	return out
}

// IceFromEnv: without settings, Google's public STUN server helps devices
// find their public address. Set STUN_URLS= (empty) to use none, or point it
// and TURN_URLS at your own coturn.
func IceFromEnv() IceConfig {
	return IceConfig{
		stun:       urlList("STUN_URLS", "stun:stun.l.google.com:19302"),
		turn:       urlList("TURN_URLS", ""),
		turnSecret: os.Getenv("TURN_SECRET"),
	}
}

func (c IceConfig) HasTurn() bool { return len(c.turn) > 0 && c.turnSecret != "" }

// ServersFor: the servers for one user. TURN gets coturn's "REST API"
// credentials: the username carries an expiry, the password is an HMAC of it.
func (c IceConfig) ServersFor(u db.User) []proto.IceServer {
	servers := []proto.IceServer{}
	if len(c.stun) > 0 {
		servers = append(servers, proto.IceServer{URLs: c.stun})
	}
	if c.HasTurn() {
		username := fmt.Sprintf("%d:%d", time.Now().Unix()+turnTTLSecs, u.ID)
		mac := hmac.New(sha1.New, []byte(c.turnSecret))
		mac.Write([]byte(username))
		credential := base64.StdEncoding.EncodeToString(mac.Sum(nil))
		servers = append(servers, proto.IceServer{URLs: c.turn, Username: &username, Credential: &credential})
	}
	return servers
}

type call struct {
	conversationID int64
	caller         int64
	callerName     string
	callee         int64
	offer          string
	video          bool
	answered       bool
	// The caller was told it rings (once, from the first device that does).
	ringing bool
	// Lets the callee's phone decline from its ringing screen without signing
	// in (it travels only inside the encrypted call notification).
	declineSecret string
}

func (c *call) other(userID int64) (int64, bool) {
	switch userID {
	case c.caller:
		return c.callee, true
	case c.callee:
		return c.caller, true
	}
	return 0, false
}

// kind: "voice call" or "video call", for notifications.
func (c *call) kind() string {
	if c.video {
		return "video call"
	}
	return "voice call"
}

func (c *call) incoming(callID string) proto.ServerEvent {
	return proto.EvCallIncoming(callID, c.conversationID, c.callerName, c.offer, c.video)
}

type Calls struct {
	mu     sync.Mutex
	active map[string]*call
}

func NewCalls() *Calls { return &Calls{active: map[string]*call{}} }

// Busy: in a one-to-one call (ringing included).
func (cs *Calls) Busy(userID int64) bool {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	return cs.busyLocked(userID)
}

func (cs *Calls) busyLocked(userID int64) bool {
	for _, c := range cs.active {
		if _, ok := c.other(userID); ok {
			return true
		}
	}
	return false
}

func (cs *Calls) get(callID string) (call, bool) {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	c, ok := cs.active[callID]
	if !ok {
		return call{}, false
	}
	return *c, true
}

func (cs *Calls) take(callID string) (call, bool) {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	c, ok := cs.active[callID]
	if !ok {
		return call{}, false
	}
	delete(cs.active, callID)
	return *c, true
}

func (cs *Calls) involving(userID int64) map[string]call {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	out := map[string]call{}
	for id, c := range cs.active {
		if _, ok := c.other(userID); ok {
			out[id] = *c
		}
	}
	return out
}

func validCallID(id string) bool {
	if len(id) < 8 || len(id) > 64 {
		return false
	}
	for i := 0; i < len(id); i++ {
		b := id[i]
		if !(b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || b == '-') {
			return false
		}
	}
	return true
}

func errCallEnded() error { return NotFound("this call has ended") }

func (s *Service) callEnded(callID string, users []int64, reason string) {
	ev := proto.EvCallEnded(callID, reason)
	for _, u := range users {
		s.Hub.Send(u, ev)
	}
	// A phone ringing for this call stops (browsers never see this one).
	stop, _ := json.Marshal(map[string]string{"kind": "call_end", "call_id": callID})
	s.NotifyApp(users, stop)
}

func randomSecret() string {
	b := make([]byte, 16)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// same compares secrets in constant time.
func same(a, b string) bool { return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1 }

// markRinging: the callee's device is ringing; tell the caller, once.
// Either callee (the open app) or secret (the phone's ringing screen) proves it.
func (s *Service) markRinging(callID string, callee *int64, secret *string) error {
	s.Calls.mu.Lock()
	c, ok := s.Calls.active[callID]
	if !ok {
		s.Calls.mu.Unlock()
		return errCallEnded()
	}
	allowed := (callee != nil && c.callee == *callee) || (callee == nil && secret != nil && same(c.declineSecret, *secret))
	if !allowed {
		s.Calls.mu.Unlock()
		return errCallEnded()
	}
	if c.ringing || c.answered {
		s.Calls.mu.Unlock()
		return nil
	}
	c.ringing = true
	caller := c.caller
	s.Calls.mu.Unlock()
	s.Hub.Send(caller, proto.EvCallRinging(callID))
	return nil
}

// CallRinging comes from the callee's open app.
func (s *Service) CallRinging(me db.User, callID string) error {
	return s.markRinging(callID, &me.ID, nil)
}

// CallRingingWithSecret comes from the phone's ringing screen, with the
// secret from its call notification.
func (s *Service) CallRingingWithSecret(callID, secret string) error {
	return s.markRinging(callID, nil, &secret)
}

// DeclineWithSecret declines a ringing call from the phone's ringing screen.
// The secret came in that phone's encrypted call notification, so no session is needed.
func (s *Service) DeclineWithSecret(callID, secret string) error {
	c, ok := s.Calls.get(callID)
	if !ok || !same(c.declineSecret, secret) || c.answered {
		return errCallEnded()
	}
	if c, ok := s.Calls.take(callID); ok {
		s.callEnded(callID, []int64{c.caller, c.callee}, proto.EndDeclined)
	}
	return nil
}

func (s *Service) StartCall(ctx context.Context, me db.User, callID string, conversationID int64, sdp string, video bool) error {
	if !validCallID(callID) {
		return BadRequest("invalid call id")
	}
	if len(sdp) > maxSDPBytes {
		return BadRequest("call setup is too large")
	}
	if !s.Limiter.Hit("call:"+itoa(me.ID), callsPerHour, time.Hour) {
		return ErrTooManyRequests
	}
	m, err := s.Membership(ctx, me, conversationID)
	if err != nil {
		return err
	}
	if m.Kind != proto.KindDirect {
		return BadRequest("calls work in direct chats only")
	}
	// Same rule as messages: only between contacts.
	members, err := s.CanWrite(ctx, me, conversationID)
	if err != nil {
		return err
	}
	var callee int64
	for _, id := range members {
		if id != me.ID {
			callee = id
		}
	}
	if callee == 0 {
		return BadRequest("nobody to call")
	}
	if s.GroupCalls.Involves(me.ID) {
		return Conflict("you are already in a call")
	}
	if s.GroupCalls.Involves(callee) {
		s.callEnded(callID, []int64{me.ID}, proto.EndBusy)
		return nil
	}
	s.Calls.mu.Lock()
	if _, taken := s.Calls.active[callID]; taken {
		s.Calls.mu.Unlock()
		return Conflict("that call id is taken")
	}
	if s.Calls.busyLocked(me.ID) {
		s.Calls.mu.Unlock()
		return Conflict("you are already in a call")
	}
	if s.Calls.busyLocked(callee) {
		s.Calls.mu.Unlock()
		s.callEnded(callID, []int64{me.ID}, proto.EndBusy)
		return nil
	}
	c := &call{conversationID: conversationID, caller: me.ID, callerName: me.Username, callee: callee,
		offer: sdp, video: video, declineSecret: randomSecret()}
	s.Calls.active[callID] = c
	incoming, secret := c.incoming(callID), c.declineSecret
	s.Calls.mu.Unlock()

	// "Ringing" comes later, when the callee's device says it rings.
	s.Hub.Send(callee, incoming)
	// Calls follow Calm mode like messages: quiet means no ringing push.
	ring := s.FilterPush(ctx, []int64{callee}, me.ID, conversationID, PingCall, nil)
	body := "Incoming voice call"
	if video {
		body = "Incoming video call"
	}
	browsers, _ := json.Marshal(Notification{Title: me.Username, Body: body,
		Tag: "call-" + callID, URL: fmt.Sprintf("/?c=%d", conversationID)})
	s.notifyWeb(ring, browsers)
	// The app rings full screen, with Accept and Decline.
	ringing, _ := json.Marshal(map[string]any{
		"kind": "call", "call_id": callID, "from": me.Username, "video": video,
		"conversation_id": conversationID, "url": fmt.Sprintf("/?c=%d", conversationID), "secret": secret,
	})
	s.NotifyApp(ring, ringing)

	time.AfterFunc(ringTime, func() {
		s.Calls.mu.Lock()
		c, ok := s.Calls.active[callID]
		if !ok || c.answered {
			s.Calls.mu.Unlock()
			return
		}
		delete(s.Calls.active, callID)
		missed := *c
		s.Calls.mu.Unlock()
		s.callEnded(callID, []int64{missed.caller, missed.callee}, proto.EndMissed)
		s.Notify([]int64{missed.callee}, Notification{Title: missed.callerName, Body: "Missed " + missed.kind(),
			Tag: "call-" + callID, URL: fmt.Sprintf("/?c=%d", missed.conversationID)})
	})
	return nil
}

func (s *Service) AnswerCall(me db.User, callID, sdp string) error {
	if len(sdp) > maxSDPBytes {
		return BadRequest("call setup is too large")
	}
	s.Calls.mu.Lock()
	c, ok := s.Calls.active[callID]
	if !ok || c.callee != me.ID || c.answered {
		s.Calls.mu.Unlock()
		return errCallEnded()
	}
	c.answered = true
	caller := c.caller
	s.Calls.mu.Unlock()
	s.Hub.Send(caller, proto.EvCallAccepted(callID, sdp))
	// My other devices stop ringing (the one that answered ignores this).
	s.callEnded(callID, []int64{me.ID}, proto.EndAnsweredElsewhere)
	return nil
}

func (s *Service) CallIce(me db.User, callID, candidate string) error {
	if len(candidate) > maxCandidateBytes {
		return BadRequest("call setup is too large")
	}
	c, ok := s.Calls.get(callID)
	if !ok {
		return errCallEnded()
	}
	other, ok := c.other(me.ID)
	if !ok {
		return errCallEnded()
	}
	s.Hub.Send(other, proto.EvCallIce(callID, candidate))
	return nil
}

// EndCall: hang up, cancel before they answer, or decline a ringing call.
func (s *Service) EndCall(me db.User, callID string) {
	c, ok := s.Calls.get(callID)
	if !ok {
		return
	}
	if _, ok := c.other(me.ID); !ok {
		return
	}
	if c, ok = s.Calls.take(callID); !ok {
		return
	}
	reason := proto.EndHungUp
	if !c.answered && me.ID == c.callee {
		reason = proto.EndDeclined
	}
	s.callEnded(callID, []int64{c.caller, c.callee}, reason)
}

// RingingFor: a device that connects while a call is ringing for it should ring too.
func (s *Service) RingingFor(userID int64) []proto.ServerEvent {
	var out []proto.ServerEvent
	for id, c := range s.Calls.involving(userID) {
		if c.callee == userID && !c.answered {
			out = append(out, c.incoming(id))
		}
	}
	return out
}

// CallsWentOffline: when someone's last connection drops, give it a moment
// to come back, then end their calls. A call still ringing for someone
// offline is left to its timeout, since they may open the app from the notification.
func (s *Service) CallsWentOffline(userID int64) {
	time.AfterFunc(reconnectTime, func() {
		if s.Hub.IsOnline(userID) {
			return
		}
		for id, c := range s.Calls.involving(userID) {
			if c.callee == userID && !c.answered {
				continue
			}
			if _, ok := s.Calls.take(id); ok {
				s.callEnded(id, []int64{c.caller, c.callee}, proto.EndConnectionLost)
			}
		}
	})
}

// ---------- group calls ----------
//
// Up to proto.MaxGroupCall people in a group, each connected directly to
// every other. The server keeps who is in each group's call and passes
// connection setup between two of them; sound and video never touch it.
// Whoever joins later connects to everyone already there, so two people never
// both start the same connection.

const maxSignalBytes = 32 * 1024

type participant struct {
	userID   int64
	username string
	device   string
	// The live connection it joined over; when that drops, it leaves.
	connID uint64
}

type room struct {
	participants []participant
	startedAt    int64
}

func (r *room) event(conversationID int64) proto.ServerEvent {
	ps := make([]proto.CallParticipant, len(r.participants))
	for i, p := range r.participants {
		ps[i] = proto.CallParticipant{Username: p.username, Device: p.device}
	}
	return proto.EvGroupCall(conversationID, ps, r.startedAt)
}

type GroupCalls struct {
	mu    sync.Mutex
	rooms map[int64]*room
}

func NewGroupCalls() *GroupCalls { return &GroupCalls{rooms: map[int64]*room{}} }

// Involves: in any group call, on any device.
func (g *GroupCalls) Involves(userID int64) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, r := range g.rooms {
		for _, p := range r.participants {
			if p.userID == userID {
				return true
			}
		}
	}
	return false
}

func validDevice(id string) bool { return validCallID(id) }

// announceGroupCall tells every member of the group who is in its call now.
func (s *Service) announceGroupCall(ctx context.Context, conversationID int64, ev proto.ServerEvent) {
	members, err := s.DB.MemberIDs(ctx, conversationID)
	if err != nil {
		s.Log.Warn("announcing a group call", "err", err)
		return
	}
	s.sendAll(members, ev)
}

func (s *Service) JoinGroupCall(ctx context.Context, me db.User, connID uint64, conversationID int64, device string) error {
	if !validDevice(device) {
		return BadRequest("invalid device id")
	}
	m, err := s.Membership(ctx, me, conversationID)
	if err != nil {
		return err
	}
	if m.Kind != proto.KindGroup {
		return BadRequest("group calls work in groups; call a contact from your chat")
	}
	if s.Calls.Busy(me.ID) {
		return Conflict("you are already in a call")
	}
	g := s.GroupCalls
	g.mu.Lock()
	for id, r := range g.rooms {
		if id == conversationID {
			continue
		}
		for _, p := range r.participants {
			if p.userID == me.ID {
				g.mu.Unlock()
				return Conflict("you are already in another call")
			}
		}
	}
	r, exists := g.rooms[conversationID]
	started := !exists
	if !exists {
		r = &room{startedAt: db.NowMillis()}
		g.rooms[conversationID] = r
	}
	found := false
	for i := range r.participants {
		if r.participants[i].userID != me.ID {
			continue
		}
		found = true
		if r.participants[i].device != device {
			if len(r.participants) == 0 {
				delete(g.rooms, conversationID)
			}
			g.mu.Unlock()
			return Conflict("you are in this call on another device")
		}
		// Back after a reconnect: same place in the call, new connection.
		r.participants[i].connID = connID
	}
	if !found {
		if len(r.participants) >= proto.MaxGroupCall {
			g.mu.Unlock()
			return BadRequest("this call is full (%d people at most)", proto.MaxGroupCall)
		}
		r.participants = append(r.participants, participant{me.ID, me.Username, device, connID})
	}
	ev := r.event(conversationID)
	g.mu.Unlock()

	s.announceGroupCall(ctx, conversationID, ev)
	if started {
		// A gentle notice, not a ring: people join if they can.
		members, err := s.DB.MemberIDs(ctx, conversationID)
		if err != nil {
			return err
		}
		var others []int64
		for _, id := range members {
			if id != me.ID {
				others = append(others, id)
			}
		}
		notify := s.FilterPush(ctx, others, me.ID, conversationID, PingCall, nil)
		title := "Group"
		if t, err := s.DB.ConversationTitle(ctx, conversationID); err != nil {
			return err
		} else if t != nil {
			title = *t
		}
		s.Notify(notify, Notification{Title: title, Body: me.Username + " started a call. Join if you can.",
			Tag: fmt.Sprintf("group-call-%d", conversationID), URL: fmt.Sprintf("/?c=%d", conversationID)})
	}
	return nil
}

// removeWhere removes participants matching gone and tells the groups affected.
func (s *Service) removeWhere(ctx context.Context, gone func(conversationID int64, p participant) bool) {
	g := s.GroupCalls
	type change struct {
		id int64
		ev proto.ServerEvent
	}
	var changed []change
	g.mu.Lock()
	for id, r := range g.rooms {
		kept := r.participants[:0]
		for _, p := range r.participants {
			if !gone(id, p) {
				kept = append(kept, p)
			}
		}
		if len(kept) == len(r.participants) {
			continue
		}
		r.participants = kept
		if len(kept) == 0 {
			delete(g.rooms, id)
			changed = append(changed, change{id, proto.EvGroupCall(id, nil, 0)})
		} else {
			changed = append(changed, change{id, r.event(id)})
		}
	}
	g.mu.Unlock()
	for _, c := range changed {
		s.announceGroupCall(ctx, c.id, c.ev)
	}
}

func (s *Service) LeaveGroupCall(ctx context.Context, me db.User, conversationID int64, device string) {
	s.removeWhere(ctx, func(id int64, p participant) bool {
		return id == conversationID && p.userID == me.ID && p.device == device
	})
}

func (s *Service) GroupCallSignal(me db.User, conversationID int64, device, to, toDevice, signal string) error {
	if len(signal) > maxSignalBytes {
		return BadRequest("call setup is too large")
	}
	g := s.GroupCalls
	g.mu.Lock()
	r, ok := g.rooms[conversationID]
	if !ok {
		g.mu.Unlock()
		return NotFound("this call has ended")
	}
	mine := false
	var target int64
	for _, p := range r.participants {
		if p.userID == me.ID && p.device == device {
			mine = true
		}
		if p.username == to && p.device == toDevice {
			target = p.userID
		}
	}
	g.mu.Unlock()
	// Someone just left; nothing to do.
	if !mine || target == 0 {
		return nil
	}
	s.Hub.Send(target, proto.EvGroupCallSignal(conversationID, me.Username, device, toDevice, signal))
	return nil
}

// GroupCallsFor: calls going on in the user's groups, for a device that just connected.
func (s *Service) GroupCallsFor(ctx context.Context, userID int64) []proto.ServerEvent {
	g := s.GroupCalls
	g.mu.Lock()
	events := map[int64]proto.ServerEvent{}
	for id, r := range g.rooms {
		events[id] = r.event(id)
	}
	g.mu.Unlock()
	var out []proto.ServerEvent
	for id, ev := range events {
		if m, err := s.DB.Membership(ctx, id, userID); err == nil && m != nil {
			out = append(out, ev)
		}
	}
	return out
}

// GroupConnectionClosed: when a connection drops, whoever joined over it
// leaves the call unless it comes back (and joins again) within a few seconds.
func (s *Service) GroupConnectionClosed(userID int64, connID uint64) {
	time.AfterFunc(reconnectTime, func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		s.removeWhere(ctx, func(_ int64, p participant) bool { return p.userID == userID && p.connID == connID })
	})
}

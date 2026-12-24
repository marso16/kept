package handler

import (
	"context"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/coder/websocket"

	"kept/internal/db"
	"kept/internal/proto"
	"kept/internal/service"
)

// The live connection, calls, the web app and published downloads.

// Largest event a device may send (call setup is the biggest, 32 KB).
const maxEventBytes = 4 * 1024 * 1024

// wsUser: who is connecting, with an Authorization header (apps that can send
// one) or a single-use ?ticket= from /api/ws-ticket (browsers, which cannot).
// The session token itself is never accepted in the URL, where it would be logged.
func (a *API) wsUser(r *http.Request) (db.User, string, error) {
	if token, found := bearerToken(r); found {
		me, err := a.s.FromToken(r.Context(), token)
		return me.User, me.TokenHash, err
	}
	ticket := r.URL.Query().Get("ticket")
	if ticket == "" {
		return db.User{}, "", service.ErrUnauthorized
	}
	session, found := a.s.Tickets.Redeem(ticket)
	if !found {
		return db.User{}, "", service.ErrUnauthorized
	}
	u, err := a.s.DB.UserBySession(r.Context(), session)
	if err != nil {
		return db.User{}, "", err
	}
	if u == nil {
		return db.User{}, "", service.ErrUnauthorized
	}
	return *u, session, nil
}

func (a *API) websocket(w http.ResponseWriter, r *http.Request) {
	user, session, err := a.wsUser(r)
	if err != nil {
		a.fail(w, err)
		return
	}
	// Signing in with a ticket or header, not cookies, so other sites cannot
	// connect as the user; the app's own origin differs from the server's.
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(maxEventBytes)
	a.live(r.Context(), conn, user, session)
}

func (a *API) live(parent context.Context, conn *websocket.Conn, user db.User, session string) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	s := a.s
	connID, events, first := s.Hub.Register(user.ID, session)
	if first {
		if err := s.CameOnline(ctx, user); err != nil {
			s.Log.Warn("announcing presence", "err", err)
		}
	}
	s.Log.Info("connected", "username", user.Username, "conn", connID)

	write := func(ev proto.ServerEvent) error {
		data, err := ev.MarshalJSON()
		if err != nil {
			return err
		}
		wctx, done := context.WithTimeout(ctx, 30*time.Second)
		defer done()
		return conn.Write(wctx, websocket.MessageText, data)
	}
	// First "ready", then a call ringing for me (opened from its
	// notification), then group calls going on; events from the hub wait.
	write(proto.EvReady(user.Username))
	for _, ev := range s.RingingFor(user.ID) {
		write(ev)
	}
	for _, ev := range s.GroupCallsFor(ctx, user.ID) {
		write(ev)
	}
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case ev := <-events:
				if write(ev) != nil {
					cancel()
					return
				}
			}
		}
	}()

	for {
		kind, data, err := conn.Read(ctx)
		if err != nil {
			break
		}
		if kind != websocket.MessageText {
			continue
		}
		if err := a.handleEvent(ctx, user, connID, data); err != nil {
			_, msg := a.clientError(err)
			write(proto.EvError(msg))
		}
	}

	cancel()
	// Leaving work runs after the request ends, so it gets its own context.
	bg, done := context.WithTimeout(context.Background(), 30*time.Second)
	defer done()
	last := s.Hub.Unregister(user.ID, connID)
	s.GroupConnectionClosed(user.ID, connID)
	if last {
		if err := s.WentOffline(bg, user); err != nil {
			s.Log.Warn("announcing presence", "err", err)
		}
		s.CallsWentOffline(user.ID)
	}
	s.Log.Info("disconnected", "username", user.Username, "conn", connID)
}

func (a *API) handleEvent(ctx context.Context, user db.User, connID uint64, data []byte) error {
	s := a.s
	ev, err := proto.ParseClientEvent(data)
	if err != nil {
		return badRequest("invalid event: " + err.Error())
	}
	switch ev.Type {
	case "send":
		_, err := s.Deliver(ctx, user, ev.ConversationID, service.Outgoing{
			Body: ev.Body, ReplyTo: ev.ReplyTo, Attachments: ev.Attachments,
			ClientKey: ev.ClientKey, Mentions: ev.Mentions,
		})
		return err
	case "typing":
		return s.Typing(ctx, user, ev.ConversationID)
	case "call_start":
		return s.StartCall(ctx, user, ev.CallID, ev.ConversationID, ev.Sdp, ev.Video)
	case "call_ringing_ack":
		return s.CallRinging(user, ev.CallID)
	case "call_answer":
		return s.AnswerCall(user, ev.CallID, ev.Sdp)
	case "call_ice":
		return s.CallIce(user, ev.CallID, ev.Candidate)
	case "call_end":
		s.EndCall(user, ev.CallID)
	case "group_call_join":
		return s.JoinGroupCall(ctx, user, connID, ev.ConversationID, ev.Device)
	case "group_call_leave":
		s.LeaveGroupCall(ctx, user, ev.ConversationID, ev.Device)
	case "group_call_signal":
		return s.GroupCallSignal(user, ev.ConversationID, ev.Device, ev.To, ev.ToDevice, ev.Signal)
	}
	return nil
}

// wsTicket: a single-use ticket for opening the live connection from a browser.
func (a *API) wsTicket(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	// Connecting counts as using the device (for the Devices list).
	if err := a.s.DB.TouchSession(r.Context(), me.TokenHash); err != nil {
		return err
	}
	return ok(w, proto.WsTicket{Ticket: a.s.Tickets.Issue(me.TokenHash)})
}

// iceServers: STUN/TURN servers for connecting a call.
func (a *API) iceServers(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return ok(w, proto.IceServers{IceServers: a.s.Ice.ServersFor(me.User)})
}

type phoneCall struct {
	CallID string `json:"call_id"`
	Secret string `json:"secret"`
}

// declineFromPhone: the Android app's ringing screen declining, with the
// secret from its encrypted call notification instead of a session.
func (a *API) declineFromPhone(w http.ResponseWriter, r *http.Request) error {
	var req phoneCall
	if err := decode(r, &req); err != nil {
		return err
	}
	return done(w, a.s.DeclineWithSecret(req.CallID, req.Secret))
}

// ringingFromPhone: the phone's ringing screen says it rings.
func (a *API) ringingFromPhone(w http.ResponseWriter, r *http.Request) error {
	var req phoneCall
	if err := decode(r, &req); err != nil {
		return err
	}
	return done(w, a.s.CallRingingWithSecret(req.CallID, req.Secret))
}

// ---------- the web app ----------

// serveWeb serves the built React app from webDir. Paths like /add/<code>
// belong to the app and get index.html; a missing file stays a 404.
func (a *API) serveWeb(w http.ResponseWriter, r *http.Request) {
	p := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if strings.HasPrefix(p, "api/") || p == "api" || p == "ws" {
		http.NotFound(w, r)
		return
	}
	if p == "" {
		p = "index.html"
	}
	if a.serveAsset(w, r, p) {
		return
	}
	if strings.Contains(path.Base(p), ".") {
		http.NotFound(w, r)
		return
	}
	if !a.serveAsset(w, r, "index.html") {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusServiceUnavailable)
		w.Write([]byte("The web app is not built yet. Run `npm install && npm run build` in frontend/."))
	}
}

func (a *API) serveAsset(w http.ResponseWriter, r *http.Request, p string) bool {
	data, err := os.ReadFile(filepath.Join(a.webDir, filepath.FromSlash(p)))
	if err != nil {
		return false
	}
	kind := mime.TypeByExtension(path.Ext(p))
	if kind == "" {
		kind = http.DetectContentType(data)
	}
	// Vite puts a content hash in every file name under assets/, so they never change.
	cache := "no-cache"
	if strings.HasPrefix(p, "assets/") {
		cache = "public, max-age=31536000, immutable"
	}
	w.Header().Set("Content-Type", kind)
	w.Header().Set("Cache-Control", cache)
	if r.Method != http.MethodHead {
		w.Write(data)
	}
	return true
}

// downloadFile: files published next to the app, such as the Android app and
// its version, from downloadsDir (read at request time, so publishing a new
// app needs no restart). Only plain file names, nothing in subfolders.
func (a *API) downloadFile(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	plain := name != "" && !strings.HasPrefix(name, ".")
	for i := 0; i < len(name); i++ {
		c := name[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '.' || c == '-' || c == '_') {
			plain = false
		}
	}
	var kind string
	switch path.Ext(name) {
	case ".apk":
		kind = "application/vnd.android.package-archive"
	case ".json":
		kind = "application/json"
	}
	if !plain || kind == "" {
		http.NotFound(w, r)
		return
	}
	data, err := os.ReadFile(filepath.Join(a.downloadsDir, name))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", kind)
	// Always ask again, so a new version shows up at once.
	w.Header().Set("Cache-Control", "no-cache")
	w.Write(data)
}

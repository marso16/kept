// Package handler is Kept's HTTP API: it reads requests, asks the service
// layer, and writes the answers. No rules live here.
package handler

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"kept/internal/proto"
	"kept/internal/service"
)

// Request bodies larger than this are refused, unless a route allows more.
const defaultBodyLimit = 2 * 1024 * 1024

type API struct {
	s *service.Service
	// The built web app (frontend/dist).
	webDir string
	// Files published next to the app, such as the Android app.
	downloadsDir string
}

func New(s *service.Service, webDir, downloadsDir string) *API {
	return &API{s: s, webDir: webDir, downloadsDir: downloadsDir}
}

// ---------- answers ----------

func writeJSON(w http.ResponseWriter, status int, v any) error {
	body, err := proto.MarshalLists(v)
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, err = w.Write(body)
	return err
}

func ok(w http.ResponseWriter, v any) error      { return writeJSON(w, http.StatusOK, v) }
func created(w http.ResponseWriter, v any) error { return writeJSON(w, http.StatusCreated, v) }
func noContent(w http.ResponseWriter) error {
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// clientError: what the device is told about err. Internal errors are logged
// and stay vague.
func (a *API) clientError(err error) (int, string) {
	if e, ok := service.AsError(err); ok {
		return e.Status, e.Message
	}
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		return http.StatusRequestEntityTooLarge, "the request is too large"
	}
	a.s.Log.Error("internal error", "err", err)
	return http.StatusInternalServerError, "internal server error"
}

func (a *API) fail(w http.ResponseWriter, err error) {
	status, msg := a.clientError(err)
	writeJSON(w, status, proto.ErrorBody{Error: msg})
}

// ---------- reading requests ----------

func badRequest(msg string) error { return service.BadRequest("%s", msg) }

// decode reads a JSON body into v.
func decode(r *http.Request, v any) error {
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			return err
		}
		return badRequest("invalid request body: " + err.Error())
	}
	return nil
}

// decodeOptional reads a JSON body into v if there is one.
func decodeOptional(r *http.Request, v any) error {
	body, err := io.ReadAll(r.Body)
	if err != nil {
		return err
	}
	if len(strings.TrimSpace(string(body))) == 0 {
		return nil
	}
	if err := json.Unmarshal(body, v); err != nil {
		return badRequest("invalid request body: " + err.Error())
	}
	return nil
}

func pathInt(r *http.Request, name string) (int64, error) {
	n, err := strconv.ParseInt(r.PathValue(name), 10, 64)
	if err != nil {
		return 0, badRequest("invalid " + name + " in the address")
	}
	return n, nil
}

// queryInt: an optional number in the query string.
func queryInt(r *http.Request, name string) (*int64, error) {
	v := r.URL.Query().Get(name)
	if v == "" {
		return nil, nil
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil {
		return nil, badRequest("invalid " + name)
	}
	return &n, nil
}

// queryBool: an optional true/false in the query string.
func queryBool(r *http.Request, name string) (bool, error) {
	switch r.URL.Query().Get(name) {
	case "", "false":
		return false, nil
	case "true":
		return true, nil
	}
	return false, badRequest("invalid " + name)
}

func bearerToken(r *http.Request) (string, bool) {
	return strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
}

func (a *API) auth(r *http.Request) (service.Auth, error) {
	token, found := bearerToken(r)
	if !found {
		return service.Auth{}, service.ErrUnauthorized
	}
	return a.s.FromToken(r.Context(), token)
}

// ---------- wiring ----------

type handlerFunc func(w http.ResponseWriter, r *http.Request) error
type authedFunc func(w http.ResponseWriter, r *http.Request, me service.Auth) error

func (a *API) open(limit int64, f handlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, limit)
		if err := f(w, r); err != nil {
			a.fail(w, err)
		}
	})
}

func (a *API) authed(limit int64, f authedFunc) http.Handler {
	return a.open(limit, func(w http.ResponseWriter, r *http.Request) error {
		me, err := a.auth(r)
		if err != nil {
			return err
		}
		return f(w, r, me)
	})
}

// Router: every route of the API, the live connection and the web app.
func (a *API) Router() http.Handler {
	mux := http.NewServeMux()
	public := func(pattern string, f handlerFunc) { mux.Handle(pattern, a.open(defaultBodyLimit, f)) }
	private := func(pattern string, f authedFunc) { mux.Handle(pattern, a.authed(defaultBodyLimit, f)) }
	big := func(pattern string, limit int64, f authedFunc) { mux.Handle(pattern, a.authed(limit, f)) }

	// Accounts and keys.
	public("POST /api/register", a.register)
	public("POST /api/login", a.login)
	private("POST /api/logout", a.logout)
	public("POST /api/recover", a.recover)
	public("POST /api/recover/key", a.recoverKey)
	public("GET /api/prelogin/{username}", a.prelogin)
	private("GET /api/me/key", a.myKey)
	private("POST /api/me/key", a.setupKeys)
	private("GET /api/conversations/{id}/keys", a.conversationKeys)
	private("POST /api/conversations/{id}/keys", a.addConversationKey)
	private("GET /api/conversations/{id}/member-keys", a.memberKeys)
	private("GET /api/me/recovery-codes", a.recoveryStatus)
	private("POST /api/me/recovery-codes", a.newRecoveryCodes)

	// Me.
	private("GET /api/me", a.me)
	private("DELETE /api/me", a.deleteAccount)
	private("POST /api/me/password", a.changePassword)
	private("GET /api/me/sessions", a.sessions)
	private("POST /api/me/sessions/sign-out-others", a.signOutOthers)
	private("GET /api/me/devices", a.devices)
	private("DELETE /api/me/devices/{id}", a.signOutDevice)
	public("POST /api/link/start", a.linkStart)
	public("POST /api/link/poll", a.linkPoll)
	private("GET /api/link/{code}", a.linkPeek)
	private("POST /api/link/{code}/approve", a.linkApprove)
	private("POST /api/link/{code}/decline", a.linkDecline)
	private("GET /api/me/export", a.export)
	private("POST /api/me/handle", a.newHandle)
	private("POST /api/me/invite", a.newInvite)
	private("GET /api/me/invites", a.myInvites)
	private("POST /api/me/invites", a.createInvite)
	private("DELETE /api/me/invites/{code}", a.revokeInvite)
	big("PUT /api/me/avatar", proto.MaxAvatarUploadBytes+1024, a.setMyAvatar)
	private("DELETE /api/me/avatar", a.removeMyAvatar)
	private("PUT /api/me/about", a.setAbout)
	private("PUT /api/conversations/{id}/description", a.setDescription)
	private("GET /api/avatars/users/{username}", a.userAvatar)
	private("GET /api/avatars/groups/{id}", a.groupAvatar)
	big("PUT /api/conversations/{id}/avatar", proto.MaxAvatarUploadBytes+1024, a.setGroupAvatar)
	private("DELETE /api/conversations/{id}/avatar", a.removeGroupAvatar)
	private("PUT /api/me/presence", a.setPresence)
	private("PUT /api/me/receipts", a.setReceipts)
	private("GET /api/me/calm", a.calm)
	private("PUT /api/me/calm/quiet-hours", a.quietHours)
	private("POST /api/me/calm/pause", a.pause)
	private("PUT /api/me/calm/digest", a.digest)
	private("PUT /api/me/calm/mentions", a.mentions)
	private("PUT /api/me/calm/break-through/{username}", a.addBreakThrough)
	private("DELETE /api/me/calm/break-through/{username}", a.removeBreakThrough)

	// Contacts.
	private("GET /api/contacts", a.contacts)
	private("POST /api/contacts/requests", a.contactRequest)
	private("DELETE /api/contacts/{username}", a.removeContact)
	private("POST /api/contacts/{username}/accept", a.acceptContact)
	private("POST /api/contacts/{username}/decline", a.declineContact)
	private("PUT /api/contacts/{username}/boundaries", a.boundaries)
	private("PUT /api/contacts/{username}/block", a.block)
	private("DELETE /api/contacts/{username}/block", a.unblock)
	private("GET /api/invites/{code}", a.invitePreview)
	private("POST /api/invites/{code}", a.acceptInvite)

	// Chats and messages.
	private("GET /api/conversations", a.conversations)
	private("POST /api/conversations/direct", a.openDirect)
	private("POST /api/groups", a.createGroup)
	private("GET /api/conversations/{id}", a.conversation)
	private("PATCH /api/conversations/{id}", a.renameGroup)
	private("POST /api/conversations/{id}/members", a.addMember)
	private("DELETE /api/conversations/{id}/members/{username}", a.removeMember)
	private("GET /api/conversations/{id}/messages", a.history)
	private("POST /api/conversations/{id}/messages", a.send)
	private("POST /api/conversations/{id}/read", a.read)
	private("PUT /api/conversations/{id}/fade", a.setFade)
	private("PUT /api/conversations/{id}/color", a.setColor)
	private("GET /api/conversations/{id}/kept", a.shelf)
	private("GET /api/conversations/{id}/media", a.media)
	private("POST /api/conversations/{id}/polls", a.createPoll)
	private("POST /api/conversations/{id}/location", a.shareLocation)
	private("PUT /api/message/{id}/location", a.moveLocation)
	private("DELETE /api/message/{id}/location", a.stopLocation)
	private("GET /api/tiles/{z}/{x}/{y}", a.tile)
	private("GET /api/conversations/{id}/scheduled", a.scheduled)
	private("POST /api/conversations/{id}/scheduled", a.schedule)
	private("PUT /api/scheduled/{id}", a.reschedule)
	private("DELETE /api/scheduled/{id}", a.cancelScheduled)
	private("POST /api/scheduled/{id}/send", a.sendScheduledNow)
	private("PUT /api/polls/{id}/vote", a.vote)
	private("POST /api/polls/{id}/close", a.closePoll)
	private("POST /api/polls/{id}/items", a.addItem)
	private("PUT /api/poll-items/{id}", a.setDone)
	private("DELETE /api/poll-items/{id}", a.removeItem)
	private("PATCH /api/message/{id}", a.edit)
	private("DELETE /api/message/{id}", a.deleteMessage)
	private("PUT /api/message/{id}/pin", a.pin)
	private("DELETE /api/message/{id}/pin", a.unpin)
	private("PUT /api/message/{id}/keep", a.keep)
	private("DELETE /api/message/{id}/keep", a.unkeep)
	private("PUT /api/message/{id}/reaction", a.react)
	private("DELETE /api/message/{id}/reaction", a.unreact)
	private("GET /api/search", a.search)

	// Files: room for the largest file plus request overhead.
	big("POST /api/conversations/{id}/attachments", proto.MaxAttachmentBytes+64*1024, a.upload)
	private("GET /api/attachments/{id}", a.download)
	private("GET /api/attachments/{id}/thumb", a.thumb)
	private("GET /api/attachments/{id}/link", a.fileLink)
	public("GET /files/{id}", a.openFile)

	// Notifications.
	private("GET /api/push", a.pushInfo)
	private("PUT /api/push/subscription", a.subscribe)
	private("DELETE /api/push/subscription", a.unsubscribe)
	private("PUT /api/push/app", a.subscribeApp)
	private("DELETE /api/push/app", a.unsubscribeApp)

	// Reports.
	private("POST /api/reports", a.report)
	private("GET /api/admin/reports", a.reports)
	private("POST /api/admin/reports/{id}/resolve", a.resolveReport)
	private("POST /api/admin/users/{username}/unsuspend", a.unsuspend)

	// Live connection and calls.
	private("POST /api/ws-ticket", a.wsTicket)
	public("GET /api/health", a.health)
	private("GET /api/calls/ice", a.iceServers)
	public("POST /api/calls/decline", a.declineFromPhone)
	public("POST /api/calls/ringing", a.ringingFromPhone)
	mux.HandleFunc("GET /ws", a.websocket)

	// The web app and published downloads.
	mux.HandleFunc("GET /download/{name}", a.downloadFile)
	mux.HandleFunc("/", a.serveWeb)

	return appOrigins(mux)
}

// appOrigins: the Android app runs the web app from its own origin and signs
// in with a token (no cookies), so its requests to this server are allowed.
// No other site is.
func appOrigins(next http.Handler) http.Handler {
	allowed := map[string]bool{"https://localhost": true, "capacitor://localhost": true}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		h := w.Header()
		h.Add("Vary", "Origin")
		if r.Method == http.MethodOptions && r.Header.Get("Access-Control-Request-Method") != "" {
			h.Add("Vary", "Access-Control-Request-Method")
			h.Add("Vary", "Access-Control-Request-Headers")
			if allowed[origin] {
				h.Set("Access-Control-Allow-Origin", origin)
				h.Set("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE")
				h.Set("Access-Control-Allow-Headers", "authorization,content-type")
				h.Set("Access-Control-Max-Age", strconv.Itoa(int(time.Hour/time.Second)))
			}
			w.WriteHeader(http.StatusOK)
			return
		}
		if allowed[origin] {
			h.Set("Access-Control-Allow-Origin", origin)
			h.Set("Access-Control-Expose-Headers", "content-type,content-length")
		}
		next.ServeHTTP(w, r)
	})
}

// health is for uptime checks: 200 when the server and its database answer.
func (a *API) health(w http.ResponseWriter, r *http.Request) error {
	if a.s.DB.Ping(r.Context()) {
		w.WriteHeader(http.StatusOK)
	} else {
		w.WriteHeader(http.StatusServiceUnavailable)
	}
	return nil
}

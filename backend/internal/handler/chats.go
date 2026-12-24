package handler

import (
	"net/http"
	"strconv"
	"strings"

	"kept/internal/db"
	"kept/internal/proto"
	"kept/internal/service"
)

// Chats, messages, polls, scheduled messages, places, search and reports.

func answer[T any](w http.ResponseWriter, v T, err error) error {
	if err != nil {
		return err
	}
	return ok(w, v)
}

func answerCreated[T any](w http.ResponseWriter, v T, err error) error {
	if err != nil {
		return err
	}
	return created(w, v)
}

func done(w http.ResponseWriter, err error) error {
	if err != nil {
		return err
	}
	return noContent(w)
}

// withID runs f with the {id} in the path.
func withID(f func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64) error) authedFunc {
	return func(w http.ResponseWriter, r *http.Request, me service.Auth) error {
		id, err := pathInt(r, "id")
		if err != nil {
			return err
		}
		return f(w, r, me, id)
	}
}

// withBody runs f with the {id} in the path and the JSON body.
func withBody[T any](f func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req T) error) authedFunc {
	return withID(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64) error {
		var req T
		if err := decode(r, &req); err != nil {
			return err
		}
		return f(w, r, me, id, req)
	})
}

// ---------- conversations ----------

func (a *API) conversations(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	list, err := a.s.Conversations(r.Context(), me.User)
	return answer(w, list, err)
}

func (a *API) conversation(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withID(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64) error {
		c, err := a.s.Summary(r.Context(), me.User, id)
		return answer(w, c, err)
	})(w, r, me)
}

func (a *API) openDirect(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.OpenDirect
	if err := decode(r, &req); err != nil {
		return err
	}
	c, err := a.s.OpenDirect(r.Context(), me.User, req.Username)
	return answer(w, c, err)
}

func (a *API) createGroup(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.CreateGroup
	if err := decode(r, &req); err != nil {
		return err
	}
	c, err := a.s.CreateGroup(r.Context(), me.User, req.Title, req.Members)
	return answerCreated(w, c, err)
}

func (a *API) renameGroup(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withBody(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req proto.RenameGroup) error {
		c, err := a.s.RenameGroup(r.Context(), me.User, id, req.Title)
		return answer(w, c, err)
	})(w, r, me)
}

func (a *API) addMember(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withBody(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req proto.AddMember) error {
		c, err := a.s.AddMember(r.Context(), me.User, id, req.Username)
		return answer(w, c, err)
	})(w, r, me)
}

func (a *API) removeMember(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withID(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64) error {
		return done(w, a.s.RemoveMember(r.Context(), me.User, id, r.PathValue("username")))
	})(w, r, me)
}

func (a *API) setColor(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withBody(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req proto.SetChatColor) error {
		c, err := a.s.SetColor(r.Context(), me.User, id, req.Color)
		return answer(w, c, err)
	})(w, r, me)
}

func (a *API) setFade(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withBody(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req proto.SetFade) error {
		c, err := a.s.SetFade(r.Context(), me.User, id, req.Seconds)
		return answer(w, c, err)
	})(w, r, me)
}

// shelf: the chat's Kept shelf.
func (a *API) shelf(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withID(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64) error {
		list, err := a.s.Shelf(r.Context(), me.User, id)
		return answer(w, list, err)
	})(w, r, me)
}

// ---------- messages ----------

func (a *API) history(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withID(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64) error {
		before, err := queryInt(r, "before")
		if err != nil {
			return err
		}
		limit := int64(50)
		if v := r.URL.Query().Get("limit"); v != "" {
			n, err := strconv.ParseUint(v, 10, 32)
			if err != nil {
				return badRequest("invalid limit")
			}
			limit = min(max(int64(n), 1), 200)
		}
		if _, err := a.s.Membership(r.Context(), me.User, id); err != nil {
			return err
		}
		list, err := a.s.DB.History(r.Context(), id, before, int(limit))
		return answer(w, list, err)
	})(w, r, me)
}

// media: messages with photos, files, voice messages or links, newest first.
func (a *API) media(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withID(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64) error {
		kind := r.URL.Query().Get("kind")
		switch kind {
		case db.MediaPhotos, db.MediaFiles, db.MediaVoice, db.MediaLinks:
		default:
			return badRequest("invalid kind")
		}
		before, err := queryInt(r, "before")
		if err != nil {
			return err
		}
		if _, err := a.s.Membership(r.Context(), me.User, id); err != nil {
			return err
		}
		list, err := a.s.DB.Media(r.Context(), id, kind, before, 60)
		return answer(w, list, err)
	})(w, r, me)
}

func (a *API) send(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withBody(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req proto.SendRequest) error {
		m, err := a.s.Deliver(r.Context(), me.User, id, service.Outgoing{
			Body: req.Body, ReplyTo: req.ReplyTo, Attachments: req.Attachments,
			ClientKey: req.ClientKey, Mentions: req.Mentions,
		})
		return answerCreated(w, m, err)
	})(w, r, me)
}

func (a *API) read(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withBody(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req proto.ReadRequest) error {
		return done(w, a.s.MarkRead(r.Context(), me.User, id, req.UpTo))
	})(w, r, me)
}

func (a *API) edit(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withBody(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req proto.EditRequest) error {
		m, err := a.s.Edit(r.Context(), me.User, id, req.Body, req.Mentions)
		return answer(w, m, err)
	})(w, r, me)
}

// messageAction answers with the message after f changed it.
func messageAction(f func(r *http.Request, me service.Auth, id int64) (proto.Message, error)) authedFunc {
	return withID(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64) error {
		m, err := f(r, me, id)
		return answer(w, m, err)
	})
}

func (a *API) deleteMessage(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return messageAction(func(r *http.Request, me service.Auth, id int64) (proto.Message, error) {
		return a.s.DeleteMessage(r.Context(), me.User, id)
	})(w, r, me)
}

func (a *API) react(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withBody(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req proto.ReactRequest) error {
		m, err := a.s.React(r.Context(), me.User, id, &req.Emoji)
		return answer(w, m, err)
	})(w, r, me)
}

func (a *API) unreact(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return messageAction(func(r *http.Request, me service.Auth, id int64) (proto.Message, error) {
		return a.s.React(r.Context(), me.User, id, nil)
	})(w, r, me)
}

func (a *API) pin(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return messageAction(func(r *http.Request, me service.Auth, id int64) (proto.Message, error) {
		return a.s.Pin(r.Context(), me.User, id, true)
	})(w, r, me)
}

func (a *API) unpin(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return messageAction(func(r *http.Request, me service.Auth, id int64) (proto.Message, error) {
		return a.s.Pin(r.Context(), me.User, id, false)
	})(w, r, me)
}

func (a *API) keep(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return messageAction(func(r *http.Request, me service.Auth, id int64) (proto.Message, error) {
		return a.s.Keep(r.Context(), me.User, id, true)
	})(w, r, me)
}

func (a *API) unkeep(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return messageAction(func(r *http.Request, me service.Auth, id int64) (proto.Message, error) {
		return a.s.Keep(r.Context(), me.User, id, false)
	})(w, r, me)
}

// ---------- polls ----------

func (a *API) createPoll(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withBody(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req proto.NewPoll) error {
		m, err := a.s.CreatePoll(r.Context(), me.User, id, req)
		return answerCreated(w, m, err)
	})(w, r, me)
}

func (a *API) vote(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withBody(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req proto.Vote) error {
		m, err := a.s.Vote(r.Context(), me.User, id, req.Items)
		return answer(w, m, err)
	})(w, r, me)
}

func (a *API) closePoll(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return messageAction(func(r *http.Request, me service.Auth, id int64) (proto.Message, error) {
		return a.s.ClosePoll(r.Context(), me.User, id)
	})(w, r, me)
}

func (a *API) addItem(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withBody(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req proto.NewItem) error {
		m, err := a.s.AddItem(r.Context(), me.User, id, req.Text)
		return answer(w, m, err)
	})(w, r, me)
}

func (a *API) setDone(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withBody(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req proto.SetDone) error {
		m, err := a.s.SetDone(r.Context(), me.User, id, req.Done)
		return answer(w, m, err)
	})(w, r, me)
}

func (a *API) removeItem(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return messageAction(func(r *http.Request, me service.Auth, id int64) (proto.Message, error) {
		return a.s.RemoveItem(r.Context(), me.User, id)
	})(w, r, me)
}

// ---------- scheduled ----------

// scheduled: my messages waiting to be sent in this chat.
func (a *API) scheduled(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withID(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64) error {
		list, err := a.s.Scheduled(r.Context(), me.User, id)
		return answer(w, list, err)
	})(w, r, me)
}

func (a *API) schedule(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withBody(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req proto.ScheduleRequest) error {
		list, err := a.s.Schedule(r.Context(), me.User, id, req)
		return answerCreated(w, list, err)
	})(w, r, me)
}

type reschedule struct {
	SendAt int64 `json:"send_at"`
}

func (a *API) reschedule(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withBody(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req reschedule) error {
		list, err := a.s.Reschedule(r.Context(), me.User, id, req.SendAt)
		return answer(w, list, err)
	})(w, r, me)
}

func (a *API) cancelScheduled(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withID(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64) error {
		return done(w, a.s.CancelScheduled(r.Context(), me.User, id))
	})(w, r, me)
}

func (a *API) sendScheduledNow(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withID(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64) error {
		return done(w, a.s.SendScheduledNow(r.Context(), me.User, id))
	})(w, r, me)
}

// ---------- places ----------

func (a *API) shareLocation(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withBody(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req proto.ShareLocation) error {
		m, err := a.s.ShareLocation(r.Context(), me.User, id, req)
		return answerCreated(w, m, err)
	})(w, r, me)
}

func (a *API) moveLocation(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withBody(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req proto.MoveLocation) error {
		m, err := a.s.MoveLocation(r.Context(), me.User, id, req)
		return answer(w, m, err)
	})(w, r, me)
}

func (a *API) stopLocation(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return messageAction(func(r *http.Request, me service.Auth, id int64) (proto.Message, error) {
		return a.s.StopLocation(r.Context(), me.User, id)
	})(w, r, me)
}

// tile: a map tile, for signed-in people only (so the server is not an open map proxy).
func (a *API) tile(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	z, errZ := strconv.ParseUint(r.PathValue("z"), 10, 8)
	x, errX := strconv.ParseUint(r.PathValue("x"), 10, 32)
	if errZ != nil || errX != nil {
		return badRequest("invalid tile address")
	}
	y, err := strconv.ParseUint(strings.TrimSuffix(r.PathValue("y"), ".png"), 10, 32)
	if err != nil {
		return service.NotFound("no such tile")
	}
	png, err := service.Tile(r.Context(), uint8(z), uint32(x), uint32(y))
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "private, max-age=86400")
	_, err = w.Write(png)
	return err
}

// ---------- search and reports ----------

func (a *API) search(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	q := r.URL.Query()
	if !q.Has("q") {
		return badRequest("missing q")
	}
	conversation, err := queryInt(r, "conversation")
	if err != nil {
		return err
	}
	before, err := queryInt(r, "before")
	if err != nil {
		return err
	}
	list, err := a.s.Search(r.Context(), me.User, q.Get("q"), conversation, before)
	return answer(w, list, err)
}

func (a *API) report(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.ReportRequest
	if err := decode(r, &req); err != nil {
		return err
	}
	if err := a.s.Report(r.Context(), me.User, req); err != nil {
		return err
	}
	w.WriteHeader(http.StatusCreated)
	return nil
}

func (a *API) reports(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	status := r.URL.Query().Get("status")
	if status == "" {
		status = "open"
	}
	list, err := a.s.Reports(r.Context(), me.User, status)
	return answer(w, list, err)
}

func (a *API) resolveReport(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withBody(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req proto.ResolveReport) error {
		return done(w, a.s.ResolveReport(r.Context(), me.User, id, req.Action))
	})(w, r, me)
}

func (a *API) unsuspend(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return done(w, a.s.Unsuspend(r.Context(), me.User, r.PathValue("username")))
}

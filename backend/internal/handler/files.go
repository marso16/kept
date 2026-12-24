package handler

import (
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"

	"kept/internal/db"
	"kept/internal/proto"
	"kept/internal/service"
)

// Attachments, pictures and notification subscriptions.

// upload: the file is the raw request body. Voice messages add
// ?voice_ms=&waveform= (comma-separated bar heights, 0 to 255).
func (a *API) upload(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	q := r.URL.Query()
	var voice *proto.Voice
	if v := q.Get("voice_ms"); v != "" {
		ms, err := strconv.ParseInt(v, 10, 32)
		if err != nil {
			return badRequest("invalid voice_ms")
		}
		waveform, err := parseWaveform(q.Get("waveform"))
		if err != nil {
			return err
		}
		voice = &proto.Voice{DurationMs: int32(ms), Waveform: waveform}
	}
	encrypted, err := queryBool(r, "encrypted")
	if err != nil {
		return err
	}
	data, err := io.ReadAll(r.Body)
	if err != nil {
		return err
	}
	att, err := a.s.Upload(r.Context(), me.User, id, encrypted, voice, data)
	return answerCreated(w, att, err)
}

func parseWaveform(text string) ([]int, error) {
	out := []int{}
	for _, part := range strings.Split(text, ",") {
		if part == "" {
			continue
		}
		n, err := strconv.ParseUint(strings.TrimSpace(part), 10, 8)
		if err != nil {
			return nil, badRequest("the waveform is not valid")
		}
		out = append(out, int(n))
	}
	return out, nil
}

// fileLink: a short-lived link for the browser to load the file itself.
func (a *API) fileLink(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	thumb, err := queryBool(r, "thumb")
	if err != nil {
		return err
	}
	url, err := a.s.FileLink(r.Context(), me.User, id, thumb)
	return answer(w, proto.FileLink{URL: url}, err)
}

// openFile is opened by the browser from a signed link; no login header needed.
func (a *API) openFile(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	q := r.URL.Query()
	thumb, err := queryBool(r, "thumb")
	if err != nil {
		return err
	}
	download, err := queryBool(r, "download")
	if err != nil {
		return err
	}
	expires, err := strconv.ParseInt(q.Get("expires"), 10, 64)
	if err != nil || !q.Has("sig") {
		return badRequest("invalid file link")
	}
	served, err := a.s.OpenLink(r.Context(), id, thumb, expires, q.Get("sig"))
	if err != nil {
		return err
	}
	return sendFile(w, served, download)
}

func (a *API) download(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return a.serveAttachment(w, r, me, false)
}

func (a *API) thumb(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return a.serveAttachment(w, r, me, true)
}

func (a *API) serveAttachment(w http.ResponseWriter, r *http.Request, me service.Auth, thumb bool) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	served, err := a.s.Download(r.Context(), me.User, id, thumb)
	if err != nil {
		return err
	}
	return sendFile(w, served, false)
}

// encodeName: RFC 5987 encoding, so any file name survives the header.
func encodeName(name string) string {
	var b strings.Builder
	for i := 0; i < len(name); i++ {
		c := name[i]
		if c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || strings.IndexByte("-._~", c) >= 0 {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

// sendFile streams the file. Only safe image types are shown in the browser;
// anything else downloads, and the sandbox policy stops a file from running
// script on this site.
func sendFile(w http.ResponseWriter, served service.Served, forceDownload bool) error {
	defer served.Body.Close()
	disposition := "attachment"
	if served.Inline && !forceDownload {
		disposition = "inline"
	}
	h := w.Header()
	h.Set("Content-Type", served.Mime)
	h.Set("Content-Disposition", disposition+"; filename*=UTF-8''"+encodeName(served.Name))
	h.Set("Cache-Control", "private, max-age=300")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	if served.Size != nil {
		h.Set("Content-Length", strconv.FormatInt(*served.Size, 10))
	}
	w.WriteHeader(http.StatusOK)
	// Once streaming started, an error can only cut the response short.
	io.Copy(w, served.Body)
	return nil
}

// ---------- pictures ----------

// image: links carry the version (?v=), so a picture can be cached for good.
func image(w http.ResponseWriter, pic db.AvatarImage, err error) error {
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	_, err = w.Write(pic.JPEG)
	return err
}

func large(r *http.Request) bool { return r.URL.Query().Get("size") == "large" }

func (a *API) setMyAvatar(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	data, err := io.ReadAll(r.Body)
	if err != nil {
		return err
	}
	if err := a.s.SetMyPicture(r.Context(), me.User, data); err != nil {
		return err
	}
	return a.profile(w, r, me.User)
}

func (a *API) removeMyAvatar(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	if err := a.s.SetMyPicture(r.Context(), me.User, nil); err != nil {
		return err
	}
	return a.profile(w, r, me.User)
}

func (a *API) summary(w http.ResponseWriter, r *http.Request, me service.Auth, id int64) error {
	c, err := a.s.Summary(r.Context(), me.User, id)
	return answer(w, c, err)
}

func (a *API) setGroupAvatar(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withID(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64) error {
		data, err := io.ReadAll(r.Body)
		if err != nil {
			return err
		}
		if err := a.s.SetGroupPicture(r.Context(), me.User, id, data); err != nil {
			return err
		}
		return a.summary(w, r, me, id)
	})(w, r, me)
}

func (a *API) removeGroupAvatar(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withID(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64) error {
		if err := a.s.SetGroupPicture(r.Context(), me.User, id, nil); err != nil {
			return err
		}
		return a.summary(w, r, me, id)
	})(w, r, me)
}

func (a *API) userAvatar(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	pic, err := a.s.UserPicture(r.Context(), me.User, r.PathValue("username"), large(r))
	return image(w, pic, err)
}

func (a *API) groupAvatar(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withID(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64) error {
		pic, err := a.s.GroupPicture(r.Context(), me.User, id, large(r))
		return image(w, pic, err)
	})(w, r, me)
}

type text struct {
	Text string `json:"text"`
}

func (a *API) setAbout(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req text
	if err := decode(r, &req); err != nil {
		return err
	}
	if err := a.s.SetAbout(r.Context(), me.User, req.Text); err != nil {
		return err
	}
	return a.profile(w, r, me.User)
}

func (a *API) setDescription(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return withBody(func(w http.ResponseWriter, r *http.Request, me service.Auth, id int64, req text) error {
		if err := a.s.SetDescription(r.Context(), me.User, id, req.Text); err != nil {
			return err
		}
		return a.summary(w, r, me, id)
	})(w, r, me)
}

// ---------- notifications ----------

func (a *API) pushInfo(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	info := proto.PushInfo{App: a.s.FCM != nil}
	if a.s.Push != nil {
		key := a.s.Push.PublicKey()
		info.PublicKey = &key
	}
	return ok(w, info)
}

func looksLikeKey(s string, maxLen int) bool {
	if s == "" || len(s) > maxLen {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_' || c == '=') {
			return false
		}
	}
	return true
}

func (a *API) subscribe(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var sub proto.PushSubscription
	if err := decode(r, &sub); err != nil {
		return err
	}
	if a.s.Push == nil {
		return service.Unavailable("notifications are not set up on this server")
	}
	if !service.AllowedEndpoint(sub.Endpoint) {
		return badRequest("this browser's push service is not supported")
	}
	if !looksLikeKey(sub.Keys.P256dh, 200) || !looksLikeKey(sub.Keys.Auth, 100) {
		return badRequest("invalid push keys")
	}
	return done(w, a.s.DB.SavePush(r.Context(), me.User.ID, me.TokenHash, sub.Endpoint, sub.Keys.P256dh, sub.Keys.Auth))
}

func (a *API) unsubscribe(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.RemovePush
	if err := decode(r, &req); err != nil {
		return err
	}
	return done(w, a.s.DB.DeletePush(r.Context(), me.User.ID, req.Endpoint))
}

func (a *API) subscribeApp(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var dev proto.AppPushDevice
	if err := decode(r, &dev); err != nil {
		return err
	}
	if a.s.FCM == nil {
		return service.Unavailable("app notifications are not set up on this server")
	}
	// Firebase tokens are long strings of letters, digits and a few marks.
	tokenOK := len(dev.Token) >= 20 && len(dev.Token) <= 4096
	for i := 0; i < len(dev.Token); i++ {
		c := dev.Token[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_' || c == ':') {
			tokenOK = false
		}
	}
	key, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(dev.Key, "="))
	if !tokenOK || err != nil || len(key) != 32 {
		return badRequest("invalid app device")
	}
	return done(w, a.s.DB.SaveAppDevice(r.Context(), me.User.ID, me.TokenHash, dev.Token, key))
}

func (a *API) unsubscribeApp(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.RemoveAppPush
	if err := decode(r, &req); err != nil {
		return err
	}
	return done(w, a.s.DB.DeleteAppDevice(r.Context(), me.User.ID, req.Token))
}

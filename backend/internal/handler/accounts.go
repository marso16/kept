package handler

import (
	"net/http"

	"kept/internal/db"
	"kept/internal/proto"
	"kept/internal/service"
)

// Accounts, sessions, keys, devices, contacts and settings.

func validateCredentials(c proto.Credentials) error {
	ok := len(c.Username) >= 3 && len(c.Username) <= 32
	for _, ch := range c.Username {
		if !(ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9' || ch == '_') {
			ok = false
		}
	}
	if !ok {
		return badRequest("username must be 3-32 characters of letters, digits or _")
	}
	return service.CheckNewPassword(c.Password)
}

func deviceLabel(r *http.Request) string { return service.DeviceLabel(r.UserAgent()) }

// issueSession: a new session for u, with what the device needs to open its
// keys: the private key locked with the password, or needs_keys for an
// account from before encryption.
func (a *API) issueSession(r *http.Request, u db.User, label string) (proto.AuthResponse, error) {
	token := service.NewToken()
	if err := a.s.DB.CreateSession(r.Context(), u.ID, service.HashToken(token), label); err != nil {
		return proto.AuthResponse{}, err
	}
	keys, err := a.s.DB.AccountKeys(r.Context(), u.ID)
	if err != nil {
		return proto.AuthResponse{}, err
	}
	return proto.AuthResponse{
		Token:     token,
		Username:  u.Username,
		NeedsKeys: keys.Kdf == "legacy" || keys.KeyBox == nil,
		KeyBox:    keys.KeyBox,
		Salt:      keys.Salt,
	}, nil
}

func (a *API) register(w http.ResponseWriter, r *http.Request) error {
	var c proto.Credentials
	if err := decode(r, &c); err != nil {
		return err
	}
	if err := validateCredentials(c); err != nil {
		return err
	}
	if c.Keys == nil {
		return badRequest("Kept now encrypts every message end to end. Update Kept (or reload the page) to make an account.")
	}
	if err := service.CheckKeys(*c.Keys); err != nil {
		return err
	}
	hash, err := service.HashPassword(c.Password)
	if err != nil {
		return err
	}
	ctx := r.Context()
	u, err := a.s.DB.CreateUser(ctx, c.Username, hash, service.NewDiscriminator(), service.NewInviteCode())
	if err != nil {
		return err
	}
	if u == nil {
		return service.Conflict("username is taken")
	}
	k := *c.Keys
	if err := a.s.DB.SetAccountKeys(ctx, u.ID, hash, k.Salt, k.PublicKey, k.KeyBox, service.RecoveryRows(k)); err != nil {
		return err
	}
	a.s.Log.Info("registered", "username", u.Username)
	// The device made the recovery codes and shows them itself.
	session, err := a.issueSession(r, *u, deviceLabel(r))
	if err != nil {
		return err
	}
	return created(w, session)
}

func (a *API) login(w http.ResponseWriter, r *http.Request) error {
	var c proto.Credentials
	if err := decode(r, &c); err != nil {
		return err
	}
	key := service.LoginKey(c.Username)
	if a.s.Limiter.IsLimited(key, service.LoginFailures, service.LoginWindow) {
		return service.ErrTooManyRequests
	}
	ctx := r.Context()
	u, hash, err := a.s.DB.UserWithPasswordHash(ctx, c.Username)
	if err != nil {
		return err
	}
	if u == nil || !service.VerifyPassword(c.Password, hash) {
		a.s.Limiter.Record(key)
		return service.ErrUnauthorized
	}
	suspended, err := a.s.DB.IsSuspended(ctx, u.ID)
	if err != nil {
		return err
	}
	if suspended {
		return service.Forbidden("this account is suspended")
	}
	session, err := a.issueSession(r, *u, deviceLabel(r))
	if err != nil {
		return err
	}
	return ok(w, session)
}

// recover: forgot the password; a recovery code sets a new one and signs this device in.
func (a *API) recover(w http.ResponseWriter, r *http.Request) error {
	var req proto.Recover
	if err := decode(r, &req); err != nil {
		return err
	}
	u, err := a.s.Recover(r.Context(), req.Username, req.Code, req.NewPassword, service.NewBoxFrom(req.Salt, req.KeyBox))
	if err != nil {
		return err
	}
	session, err := a.issueSession(r, u, deviceLabel(r))
	if err != nil {
		return err
	}
	return ok(w, session)
}

// recoverKey: recovering an account with keys, step one: the private key locked with the code.
func (a *API) recoverKey(w http.ResponseWriter, r *http.Request) error {
	var req proto.RecoverKeyRequest
	if err := decode(r, &req); err != nil {
		return err
	}
	k, err := a.s.LockedKey(r.Context(), req.Username, req.Code)
	if err != nil {
		return err
	}
	return ok(w, k)
}

// prelogin: before signing in, how the device turns the password into keys.
func (a *API) prelogin(w http.ResponseWriter, r *http.Request) error {
	p, err := a.s.Prelogin(r.Context(), r.PathValue("username"))
	if err != nil {
		return err
	}
	return ok(w, p)
}

func (a *API) myKey(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	k, err := a.s.MyKey(r.Context(), me.User)
	if err != nil {
		return err
	}
	return ok(w, k)
}

func (a *API) setupKeys(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.KeySetup
	if err := decode(r, &req); err != nil {
		return err
	}
	if err := a.s.SetupKeys(r.Context(), me, req); err != nil {
		return err
	}
	return noContent(w)
}

func (a *API) conversationKeys(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	k, err := a.s.ConversationKeys(r.Context(), me.User, id)
	if err != nil {
		return err
	}
	return ok(w, k)
}

// addConversationKey: 409 when someone else made one first or the members changed.
func (a *API) addConversationKey(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	var req proto.NewConversationKey
	if err := decode(r, &req); err != nil {
		return err
	}
	if err := a.s.AddConversationKey(r.Context(), me.User, id, req); err != nil {
		return err
	}
	return noContent(w)
}

func (a *API) memberKeys(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	k, err := a.s.MemberKeys(r.Context(), me.User, id)
	if err != nil {
		return err
	}
	return ok(w, k)
}

func (a *API) recoveryStatus(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	left, err := a.s.DB.RecoveryCodesLeft(r.Context(), me.User.ID)
	if err != nil {
		return err
	}
	return ok(w, proto.RecoveryStatus{Left: left})
}

func (a *API) newRecoveryCodes(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.NewRecoveryCodes
	if err := decode(r, &req); err != nil {
		return err
	}
	codes, err := a.s.RegenerateRecoveryCodes(r.Context(), me, req.Password, req.Codes)
	if err != nil {
		return err
	}
	return ok(w, proto.RecoveryCodes{Codes: codes})
}

func (a *API) logout(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	if err := a.s.DB.DeleteSession(r.Context(), me.TokenHash); err != nil {
		return err
	}
	return noContent(w)
}

// ---------- me ----------

func (a *API) profile(w http.ResponseWriter, r *http.Request, u db.User) error {
	p, err := a.s.Profile(r.Context(), u)
	if err != nil {
		return err
	}
	return ok(w, p)
}

func (a *API) me(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	return a.profile(w, r, me.User)
}

// newHandle: a new number for the handle, for when the old one was shared too widely.
func (a *API) newHandle(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	p, err := a.s.NewHandle(r.Context(), me.User)
	if err != nil {
		return err
	}
	return ok(w, p)
}

// newInvite: a new invite link; the old one stops working.
func (a *API) newInvite(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	p, err := a.s.NewInvite(r.Context(), me.User)
	if err != nil {
		return err
	}
	return ok(w, p)
}

func (a *API) setPresence(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.PresenceSetting
	if err := decode(r, &req); err != nil {
		return err
	}
	if err := a.s.SetPresenceVisible(r.Context(), me.User, req.Show); err != nil {
		return err
	}
	return noContent(w)
}

func (a *API) setReceipts(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.ReceiptSetting
	if err := decode(r, &req); err != nil {
		return err
	}
	if err := a.s.SetReceipts(r.Context(), me.User, req.Show); err != nil {
		return err
	}
	return noContent(w)
}

func (a *API) changePassword(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.ChangePassword
	if err := decode(r, &req); err != nil {
		return err
	}
	if err := a.s.ChangePassword(r.Context(), me, req.CurrentPassword, req.NewPassword, service.NewBoxFrom(req.Salt, req.KeyBox)); err != nil {
		return err
	}
	return noContent(w)
}

func (a *API) sessions(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	n, err := a.s.OtherSessions(r.Context(), me)
	if err != nil {
		return err
	}
	return ok(w, proto.Sessions{Others: n})
}

func (a *API) signOutOthers(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	if err := a.s.SignOutOthers(r.Context(), me); err != nil {
		return err
	}
	return ok(w, proto.Sessions{Others: 0})
}

func (a *API) deleteAccount(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.DeleteAccount
	if err := decode(r, &req); err != nil {
		return err
	}
	if err := a.s.DeleteAccount(r.Context(), me, req.Password); err != nil {
		return err
	}
	return noContent(w)
}

// export downloads as kept-export-<username>.json.
func (a *API) export(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	body, err := a.s.Export(r.Context(), me.User)
	if err != nil {
		return err
	}
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Set("Content-Disposition", `attachment; filename="kept-export-`+me.User.Username+`.json"`)
	h.Set("Cache-Control", "no-store")
	_, err = w.Write(body)
	return err
}

// ---------- calm ----------

func calmAnswer(w http.ResponseWriter, c proto.CalmSettings, err error) error {
	if err != nil {
		return err
	}
	return ok(w, c)
}

func (a *API) calm(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	c, err := a.s.CalmSettings(r.Context(), me.User)
	return calmAnswer(w, c, err)
}

func (a *API) quietHours(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.QuietHours
	if err := decode(r, &req); err != nil {
		return err
	}
	c, err := a.s.SetQuietHours(r.Context(), me.User, req)
	return calmAnswer(w, c, err)
}

func (a *API) digest(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.DigestSettings
	if err := decode(r, &req); err != nil {
		return err
	}
	c, err := a.s.SetDigest(r.Context(), me.User, req)
	return calmAnswer(w, c, err)
}

func (a *API) mentions(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.MentionSetting
	if err := decode(r, &req); err != nil {
		return err
	}
	c, err := a.s.SetMentions(r.Context(), me.User, req.BreakThrough)
	return calmAnswer(w, c, err)
}

func (a *API) pause(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.PauseNotifications
	if err := decode(r, &req); err != nil {
		return err
	}
	c, err := a.s.Pause(r.Context(), me.User, req.Minutes)
	return calmAnswer(w, c, err)
}

func (a *API) addBreakThrough(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	c, err := a.s.SetBreakThrough(r.Context(), me.User, r.PathValue("username"), true)
	return calmAnswer(w, c, err)
}

func (a *API) removeBreakThrough(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	c, err := a.s.SetBreakThrough(r.Context(), me.User, r.PathValue("username"), false)
	return calmAnswer(w, c, err)
}

// ---------- devices ----------

func (a *API) devices(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	list, err := a.s.Devices(r.Context(), me)
	if err != nil {
		return err
	}
	return ok(w, list)
}

func (a *API) signOutDevice(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	if err := a.s.SignOutDevice(r.Context(), me, r.PathValue("id")); err != nil {
		return err
	}
	return noContent(w)
}

// linkStart: a computer asks for a code to show.
func (a *API) linkStart(w http.ResponseWriter, r *http.Request) error {
	var req proto.LinkBegin
	if err := decodeOptional(r, &req); err != nil {
		return err
	}
	key := req.PublicKey
	if key != nil && (*key == "" || len(*key) > 512) {
		key = nil
	}
	code, secret, err := a.s.DeviceLinks.Start(deviceLabel(r), key)
	if err != nil {
		return err
	}
	return ok(w, proto.LinkStart{Code: code, Secret: secret, ExpiresIn: service.LinkTTLSeconds})
}

// linkPoll: the computer asks whether a phone approved it: 202 while
// waiting, 410 once the code expired or was declined, the new session when approved.
func (a *API) linkPoll(w http.ResponseWriter, r *http.Request) error {
	var req proto.LinkPoll
	if err := decode(r, &req); err != nil {
		return err
	}
	p := a.s.DeviceLinks.Poll(req.Code, req.Secret)
	switch p.State {
	case "waiting":
		w.WriteHeader(http.StatusAccepted)
		return nil
	case "approved":
	default:
		w.WriteHeader(http.StatusGone)
		return nil
	}
	suspended, err := a.s.DB.IsSuspended(r.Context(), p.User.ID)
	if err != nil {
		return err
	}
	if suspended {
		return service.Forbidden("this account is suspended")
	}
	a.s.Log.Info("signed in a computer with the phone", "username", p.User.Username)
	session, err := a.issueSession(r, p.User, p.Device)
	if err != nil {
		return err
	}
	// The private key comes locked for this computer, not with the password.
	if p.KeyBox != nil {
		session.KeyBox = p.KeyBox
		session.Salt = nil
	}
	return ok(w, session)
}

// linkPeek: the phone looks up a code before approving it.
func (a *API) linkPeek(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	device, key, err := a.s.PeekLink(me, r.PathValue("code"))
	if err != nil {
		return err
	}
	return ok(w, proto.LinkRequest{Device: device, PublicKey: key})
}

func (a *API) linkApprove(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.LinkApprove
	if err := decodeOptional(r, &req); err != nil {
		return err
	}
	if err := a.s.ApproveLink(me, r.PathValue("code"), req.KeyBox); err != nil {
		return err
	}
	return noContent(w)
}

func (a *API) linkDecline(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	a.s.DeviceLinks.Decline(r.PathValue("code"))
	return noContent(w)
}

// ---------- contacts and invites ----------

func (a *API) contacts(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	list, err := a.s.ContactList(r.Context(), me.User)
	if err != nil {
		return err
	}
	return ok(w, list)
}

func (a *API) contactRequest(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.ContactRequestBody
	if err := decode(r, &req); err != nil {
		return err
	}
	res, err := a.s.RequestByHandle(r.Context(), me.User, req.Handle, req.Note)
	if err != nil {
		return err
	}
	return ok(w, res)
}

func (a *API) acceptContact(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	if err := a.s.AcceptContact(r.Context(), me.User, r.PathValue("username")); err != nil {
		return err
	}
	return noContent(w)
}

func (a *API) declineContact(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	if err := a.s.DeclineContact(r.Context(), me.User, r.PathValue("username")); err != nil {
		return err
	}
	return noContent(w)
}

func (a *API) removeContact(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	if err := a.s.RemoveContact(r.Context(), me.User, r.PathValue("username")); err != nil {
		return err
	}
	return noContent(w)
}

func (a *API) block(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	if err := a.s.Block(r.Context(), me.User, r.PathValue("username")); err != nil {
		return err
	}
	return noContent(w)
}

func (a *API) unblock(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	if err := a.s.Unblock(r.Context(), me.User, r.PathValue("username")); err != nil {
		return err
	}
	return noContent(w)
}

func (a *API) boundaries(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.Boundaries
	if err := decode(r, &req); err != nil {
		return err
	}
	if err := a.s.SetBoundaries(r.Context(), me.User, r.PathValue("username"), req); err != nil {
		return err
	}
	return noContent(w)
}

// invitePreview: who an invite link belongs to, shown before accepting it.
func (a *API) invitePreview(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	owner, err := a.s.InviteOwner(r.Context(), me.User, r.PathValue("code"))
	if err != nil {
		return err
	}
	return ok(w, proto.InvitePreview{Username: owner.Username})
}

func (a *API) acceptInvite(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	res, err := a.s.AcceptInvite(r.Context(), me.User, r.PathValue("code"))
	if err != nil {
		return err
	}
	return ok(w, res)
}

// myInvites: my extra invite links that still work.
func (a *API) myInvites(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	list, err := a.s.DB.ActiveInvites(r.Context(), me.User.ID)
	if err != nil {
		return err
	}
	return ok(w, list)
}

func (a *API) createInvite(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	var req proto.NewInvite
	if err := decode(r, &req); err != nil {
		return err
	}
	link, err := a.s.CreateInvite(r.Context(), me.User, req)
	if err != nil {
		return err
	}
	return ok(w, link)
}

func (a *API) revokeInvite(w http.ResponseWriter, r *http.Request, me service.Auth) error {
	if err := a.s.RevokeInvite(r.Context(), me.User, r.PathValue("code")); err != nil {
		return err
	}
	return noContent(w)
}

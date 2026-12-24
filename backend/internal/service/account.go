package service

import (
	"context"
	"encoding/json"
	"math"
	"strings"
	"time"

	"kept/internal/db"
	"kept/internal/proto"
)

// Password changes, signing out other devices, deleting an account and
// exporting everything the user can see.

// FromToken finds the signed-in device behind a session token.
func (s *Service) FromToken(ctx context.Context, token string) (Auth, error) {
	hash := HashToken(token)
	u, err := s.DB.UserBySession(ctx, hash)
	if err != nil {
		return Auth{}, err
	}
	if u == nil {
		return Auth{}, ErrUnauthorized
	}
	return Auth{User: *u, TokenHash: hash}, nil
}

// ConfirmPassword checks password against the account, counting failures
// like sign-in does. A wrong password is 403, not 401, so the app does not
// sign the user out.
func (s *Service) ConfirmPassword(ctx context.Context, u db.User, password string) error {
	key := LoginKey(u.Username)
	if s.Limiter.IsLimited(key, LoginFailures, LoginWindow) {
		return ErrTooManyRequests
	}
	hash, err := s.DB.PasswordHash(ctx, u.ID)
	if err != nil {
		return err
	}
	if !VerifyPassword(password, hash) {
		s.Limiter.Record(key)
		return Forbidden("that password is not right")
	}
	return nil
}

// NewBox is the private key locked again with a new password (accounts with keys).
type NewBox struct {
	Salt   string
	KeyBox string
}

func NewBoxFrom(salt, keyBox *string) *NewBox {
	if salt == nil || keyBox == nil {
		return nil
	}
	return &NewBox{*salt, *keyBox}
}

// ChangePassword also signs out every other device, in case someone else
// knew the old one.
func (s *Service) ChangePassword(ctx context.Context, a Auth, current, next string, box *NewBox) error {
	if err := CheckNewPassword(next); err != nil {
		return err
	}
	if err := s.ConfirmPassword(ctx, a.User, current); err != nil {
		return err
	}
	keys, err := s.DB.AccountKeys(ctx, a.User.ID)
	if err != nil {
		return err
	}
	hash, err := HashPassword(next)
	if err != nil {
		return err
	}
	switch {
	case keys.Kdf == "legacy":
		err = s.DB.SetPassword(ctx, a.User.ID, hash)
	case box != nil:
		err = s.DB.SetPasswordAndBox(ctx, a.User.ID, hash, box.Salt, box.KeyBox)
	default:
		return BadRequest("update Kept to change this password")
	}
	if err != nil {
		return err
	}
	return s.SignOutOthers(ctx, a)
}

func (s *Service) OtherSessions(ctx context.Context, a Auth) (int64, error) {
	return s.DB.CountOtherSessions(ctx, a.User.ID, a.TokenHash)
}

// SignOutOthers ends every session except this one; their open tabs are told right away.
func (s *Service) SignOutOthers(ctx context.Context, a Auth) error {
	if _, err := s.DB.DeleteOtherSessions(ctx, a.User.ID, a.TokenHash); err != nil {
		return err
	}
	s.Hub.SignOut(a.User.ID, a.TokenHash)
	return nil
}

// DeleteAccount deletes the account for good: messages, files, contacts and
// direct chats. Groups are left properly first, so another member takes over.
func (s *Service) DeleteAccount(ctx context.Context, a Auth, password string) error {
	u := a.User
	if err := s.ConfirmPassword(ctx, u, password); err != nil {
		return err
	}
	fp, err := s.DB.AccountFootprint(ctx, u.ID)
	if err != nil {
		return err
	}
	files := fp.Files
	var groupsLeft []int64
	for _, g := range fp.Groups {
		groupFiles, err := s.DB.ConversationFiles(ctx, g)
		if err != nil {
			return err
		}
		if _, err := s.DB.RemoveMember(ctx, g, u.ID); err != nil {
			return err
		}
		left, err := s.DB.MemberIDs(ctx, g)
		if err != nil {
			return err
		}
		if len(left) == 0 {
			files = append(files, groupFiles...)
		} else {
			groupsLeft = append(groupsLeft, g)
		}
	}
	if err := s.DB.DeleteAccount(ctx, u.ID); err != nil {
		return err
	}
	s.DeleteFiles(files)
	for _, g := range groupsLeft {
		if err := s.Announce(ctx, g); err != nil {
			return err
		}
	}
	for _, d := range fp.Direct {
		s.Hub.Send(d.Partner, proto.EvConversationRemoved(d.Conversation))
	}
	for _, c := range fp.Contacts {
		s.Hub.Send(c, proto.EvContactsChanged())
	}
	s.Hub.SignOut(u.ID, "")
	s.Log.Info("account deleted", "username", u.Username)
	return nil
}

// Profile is the signed-in user's own details.
func (s *Service) Profile(ctx context.Context, u db.User) (proto.Profile, error) {
	f, err := s.DB.ProfileFields(ctx, u.ID)
	if err != nil {
		return proto.Profile{}, err
	}
	avatar, err := s.DB.AvatarVersion(ctx, u.ID)
	if err != nil {
		return proto.Profile{}, err
	}
	about, err := s.DB.About(ctx, u.ID)
	if err != nil {
		return proto.Profile{}, err
	}
	return proto.Profile{
		Handle:           FormatHandle(u.Username, f.Discriminator),
		Username:         u.Username,
		InviteCode:       f.InviteCode,
		ShowPresence:     f.ShowPresence,
		IsAdmin:          s.IsAdmin(u),
		ShowReadReceipts: f.ShowReadReceipts,
		Avatar:           avatar,
		About:            about,
	}, nil
}

// NewHandle gives the user a new number, for when the old handle was shared too widely.
func (s *Service) NewHandle(ctx context.Context, u db.User) (proto.Profile, error) {
	if err := s.DB.SetDiscriminator(ctx, u.ID, NewDiscriminator()); err != nil {
		return proto.Profile{}, err
	}
	return s.Profile(ctx, u)
}

// NewInvite makes a new invite link; the old one stops working.
func (s *Service) NewInvite(ctx context.Context, u db.User) (proto.Profile, error) {
	if err := s.DB.SetInviteCode(ctx, u.ID, NewInviteCode()); err != nil {
		return proto.Profile{}, err
	}
	return s.Profile(ctx, u)
}

type exportedConversation struct {
	proto.Conversation
	Messages []proto.Message `json:"messages"`
}

type export struct {
	ExportedAt    int64                  `json:"exported_at"`
	Profile       proto.Profile          `json:"profile"`
	Contacts      proto.ContactList      `json:"contacts"`
	Conversations []exportedConversation `json:"conversations"`
	Note          string                 `json:"note"`
}

const exportsPerHour = 5

// Export is everything the user can see, as pretty JSON.
func (s *Service) Export(ctx context.Context, u db.User) ([]byte, error) {
	if !s.Limiter.Hit("export:"+itoa(u.ID), exportsPerHour, time.Hour) {
		return nil, ErrTooManyRequests
	}
	profile, err := s.Profile(ctx, u)
	if err != nil {
		return nil, err
	}
	contacts, err := s.DB.ContactList(ctx, u.ID, func(int64) bool { return false })
	if err != nil {
		return nil, err
	}
	convs, err := s.DB.Conversations(ctx, u, nil)
	if err != nil {
		return nil, err
	}
	out := export{
		ExportedAt: db.NowMillis(),
		Profile:    profile,
		Contacts:   contacts,
		Note:       "Times are Unix milliseconds. Files are listed by name and size; download them from the app.",
	}
	for _, c := range convs {
		msgs, err := s.DB.History(ctx, c.ID, nil, math.MaxInt32)
		if err != nil {
			return nil, err
		}
		out.Conversations = append(out.Conversations, exportedConversation{c, msgs})
	}
	flat, err := proto.MarshalLists(out)
	if err != nil {
		return nil, err
	}
	var pretty strings.Builder
	var v any
	if err := json.Unmarshal(flat, &v); err != nil {
		return nil, err
	}
	enc := json.NewEncoder(&pretty)
	enc.SetIndent("", "  ")
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return []byte(strings.TrimSuffix(pretty.String(), "\n")), nil
}

// ---------- recovery codes ----------
//
// One-time codes, shown once, that let someone who forgot their password set
// a new one. Accounts with end-to-end keys make their codes on the device:
// the server gets, per code, a verifier derived from it and the private key
// locked with it, so recovering keeps every message readable. Older
// accounts' codes are made here.

const (
	recoveryCodeCount = 10
	// Wrong codes allowed per username before recovery is locked for a while.
	recoverFailures = 5
)

// newRecoveryCode looks like "k7wq-m3np-xc2h": 12 characters, no 0/o, 1/l/i.
func newRecoveryCode() string {
	c := RandomString("abcdefghjkmnpqrstuvwxyz23456789", 12)
	return c[0:4] + "-" + c[4:8] + "-" + c[8:12]
}

// HashCode compares codes without case, spaces or dashes.
func HashCode(code string) string {
	var b strings.Builder
	for _, r := range code {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		case r >= 'A' && r <= 'Z':
			b.WriteRune(r + 32)
		}
	}
	return HashToken(b.String())
}

// IssueRecoveryCodes makes a fresh set of codes; the old ones stop working.
func (s *Service) IssueRecoveryCodes(ctx context.Context, userID int64) ([]string, error) {
	codes := make([]string, recoveryCodeCount)
	hashes := make([]string, recoveryCodeCount)
	for i := range codes {
		codes[i] = newRecoveryCode()
		hashes[i] = HashCode(codes[i])
	}
	return codes, s.DB.SetRecoveryCodes(ctx, userID, hashes)
}

// RegenerateRecoveryCodes: new codes from Profile, after the password.
// Accounts with keys bring codes made on the device, and nothing is returned.
func (s *Service) RegenerateRecoveryCodes(ctx context.Context, a Auth, password string, made []proto.RecoveryKey) ([]string, error) {
	if err := s.ConfirmPassword(ctx, a.User, password); err != nil {
		return nil, err
	}
	keys, err := s.DB.AccountKeys(ctx, a.User.ID)
	if err != nil {
		return nil, err
	}
	if keys.Kdf == "legacy" {
		return s.IssueRecoveryCodes(ctx, a.User.ID)
	}
	if len(made) == 0 || len(made) > 20 {
		return nil, BadRequest("make the codes on this device (update Kept)")
	}
	rows := make([]db.RecoveryRow, len(made))
	for i, r := range made {
		rows[i] = db.RecoveryRow{Hash: HashCode(r.Verifier), KeyBox: r.KeyBox}
	}
	return []string{}, s.DB.SetRecoveryKeys(ctx, a.User.ID, rows)
}

func recoverKey(username string) string { return "recover:" + strings.ToLower(username) }

// LockedKey is step one of recovering an account with keys: the private key
// locked with this code, so the device can open it. The code is not used up yet.
func (s *Service) LockedKey(ctx context.Context, username, code string) (proto.RecoverKey, error) {
	key := recoverKey(username)
	if s.Limiter.IsLimited(key, recoverFailures, LoginWindow) {
		return proto.RecoverKey{}, ErrTooManyRequests
	}
	var box *string
	u, err := s.DB.UserByName(ctx, username)
	if err != nil {
		return proto.RecoverKey{}, err
	}
	if u != nil {
		if box, err = s.DB.RecoveryBox(ctx, u.ID, HashCode(code)); err != nil {
			return proto.RecoverKey{}, err
		}
	}
	if box == nil {
		s.Limiter.Record(key)
		return proto.RecoverKey{}, Forbidden("that username and code do not match")
	}
	return proto.RecoverKey{KeyBox: *box}, nil
}

// Recover uses a code to set a new password. Every device is signed out,
// since whoever had the old password may still be signed in somewhere.
func (s *Service) Recover(ctx context.Context, username, code, newPassword string, box *NewBox) (db.User, error) {
	if err := CheckNewPassword(newPassword); err != nil {
		return db.User{}, err
	}
	key := recoverKey(username)
	if s.Limiter.IsLimited(key, recoverFailures, LoginWindow) {
		return db.User{}, ErrTooManyRequests
	}
	u, err := s.DB.UserByName(ctx, username)
	if err != nil {
		return db.User{}, err
	}
	taken := false
	if u != nil {
		if taken, err = s.DB.TakeRecoveryCode(ctx, u.ID, HashCode(code)); err != nil {
			return db.User{}, err
		}
	}
	if u == nil || !taken {
		s.Limiter.Record(key)
		return db.User{}, Forbidden("that username and code do not match")
	}
	if suspended, err := s.DB.IsSuspended(ctx, u.ID); err != nil {
		return db.User{}, err
	} else if suspended {
		return db.User{}, Forbidden("this account is suspended")
	}
	keys, err := s.DB.AccountKeys(ctx, u.ID)
	if err != nil {
		return db.User{}, err
	}
	hash, err := HashPassword(newPassword)
	if err != nil {
		return db.User{}, err
	}
	if keys.Kdf == "legacy" {
		err = s.DB.SetPassword(ctx, u.ID, hash)
	} else if box == nil {
		return db.User{}, BadRequest("update Kept to recover this account")
	} else {
		err = s.DB.SetPasswordAndBox(ctx, u.ID, hash, box.Salt, box.KeyBox)
	}
	if err != nil {
		return db.User{}, err
	}
	if err := s.DB.DeleteAllSessions(ctx, u.ID); err != nil {
		return db.User{}, err
	}
	s.Hub.SignOut(u.ID, "")
	s.Log.Info("recovered with a code", "username", u.Username)
	return *u, nil
}

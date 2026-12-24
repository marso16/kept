package service

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"strings"

	"kept/internal/db"
	"kept/internal/proto"
)

// End-to-end encryption, the server's part: it never sees message text or
// private keys. It checks that what devices send is sealed for the right
// chat and its current key, hands out public keys and locked chat keys, and
// stores each account's private key locked with a key only devices can make.

const updateApp = "Kept now encrypts every message end to end. Update Kept (or reload the page) to keep chatting."

// CheckSealed: sealed text must belong to this chat and, unless anyEpoch,
// use its current key (otherwise the device fetches the new key and seals again).
func (s *Service) CheckSealed(ctx context.Context, conversationID int64, text string, anyEpoch bool) error {
	conversation, epoch, ok := proto.SealedTarget(text)
	if !ok {
		return BadRequest(updateApp)
	}
	if conversation != conversationID {
		return BadRequest("that message was sealed for another chat")
	}
	if anyEpoch {
		return nil
	}
	current, err := s.DB.CurrentEpoch(ctx, conversationID)
	if err != nil {
		return err
	}
	if current == nil || *current != epoch {
		return Conflict("this chat's keys changed; seal it again with the new key")
	}
	return nil
}

// CheckAllSealed checks every item of a poll or list, sealed the same way.
func (s *Service) CheckAllSealed(ctx context.Context, conversationID int64, texts []string) error {
	for _, t := range texts {
		if err := s.CheckSealed(ctx, conversationID, t, false); err != nil {
			return err
		}
		if len(t) > proto.MaxSealedChars {
			return BadRequest("that is too long")
		}
	}
	return nil
}

func b64ish(v string, max int) bool {
	if v == "" || len(v) > max {
		return false
	}
	for i := 0; i < len(v); i++ {
		b := v[i]
		if !(b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || b == '-' || b == '_' || b == '.') {
			return false
		}
	}
	return true
}

// CheckKeys: keys as a device sends them must be well-formed and of sensible size.
func CheckKeys(k proto.AccountKeys) error {
	ok := b64ish(k.Salt, 64) && b64ish(k.PublicKey, 512) && b64ish(k.KeyBox, 4096) && len(k.Recovery) <= 20
	for _, r := range k.Recovery {
		ok = ok && b64ish(r.Verifier, 128) && b64ish(r.KeyBox, 4096)
	}
	if !ok {
		return BadRequest("those keys are not valid")
	}
	return nil
}

// RecoveryRows: (code hash, locked key) pairs for storing.
func RecoveryRows(k proto.AccountKeys) []db.RecoveryRow {
	rows := make([]db.RecoveryRow, len(k.Recovery))
	for i, r := range k.Recovery {
		rows[i] = db.RecoveryRow{Hash: HashCode(r.Verifier), KeyBox: r.KeyBox}
	}
	return rows
}

// Prelogin: how a device turns this account's password into keys. Unknown
// names get a made-up but stable answer, so this does not tell who has an account.
func (s *Service) Prelogin(ctx context.Context, username string) (proto.Prelogin, error) {
	kdf, salt, found, err := s.DB.Prelogin(ctx, username)
	if err != nil {
		return proto.Prelogin{}, err
	}
	if found {
		if salt != nil {
			return proto.Prelogin{Kdf: kdf, Salt: *salt}, nil
		}
		if kdf == "legacy" {
			return proto.Prelogin{Kdf: kdf, Salt: ""}, nil
		}
	}
	secret, err := s.DB.ServerSecret(ctx, "prelogin")
	if err != nil {
		return proto.Prelogin{}, err
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(strings.ToLower(username)))
	return proto.Prelogin{Kdf: "v1", Salt: B64URL(mac.Sum(nil)[:16])}, nil
}

func (s *Service) MyKey(ctx context.Context, me db.User) (proto.MyKey, error) {
	k, err := s.DB.AccountKeys(ctx, me.ID)
	if err != nil {
		return proto.MyKey{}, err
	}
	return proto.MyKey{Kdf: k.Kdf, Salt: k.Salt, PublicKey: k.PublicKey, KeyBox: k.KeyBox}, nil
}

// SetupKeys: an account from before encryption gets its keys (on its first
// sign-in with an updated device), proving the password it had.
func (s *Service) SetupKeys(ctx context.Context, a Auth, req proto.KeySetup) error {
	k, err := s.DB.AccountKeys(ctx, a.User.ID)
	if err != nil {
		return err
	}
	if k.Kdf != "legacy" {
		return Conflict("this account already has keys")
	}
	if err := CheckKeys(req.Keys); err != nil {
		return err
	}
	if err := CheckNewPassword(req.NewPassword); err != nil {
		return err
	}
	if err := s.ConfirmPassword(ctx, a.User, req.Password); err != nil {
		return err
	}
	hash, err := HashPassword(req.NewPassword)
	if err != nil {
		return err
	}
	if err := s.DB.SetAccountKeys(ctx, a.User.ID, hash, req.Keys.Salt, req.Keys.PublicKey, req.Keys.KeyBox, RecoveryRows(req.Keys)); err != nil {
		return err
	}
	s.Log.Info("account keys set up", "username", a.User.Username)
	return nil
}

func (s *Service) MemberKeys(ctx context.Context, me db.User, conversationID int64) ([]proto.PublicKey, error) {
	if _, err := s.Membership(ctx, me, conversationID); err != nil {
		return nil, err
	}
	rows, err := s.DB.MemberKeys(ctx, conversationID)
	if err != nil {
		return nil, err
	}
	out := make([]proto.PublicKey, len(rows))
	for i, r := range rows {
		out[i] = proto.PublicKey{Username: r.Username, PublicKey: r.PublicKey}
	}
	return out, nil
}

func (s *Service) ConversationKeys(ctx context.Context, me db.User, conversationID int64) (proto.ConversationKeys, error) {
	if _, err := s.Membership(ctx, me, conversationID); err != nil {
		return proto.ConversationKeys{}, err
	}
	current, err := s.DB.CurrentEpoch(ctx, conversationID)
	if err != nil {
		return proto.ConversationKeys{}, err
	}
	newest, err := s.DB.NewestEpoch(ctx, conversationID)
	if err != nil {
		return proto.ConversationKeys{}, err
	}
	rows, err := s.DB.MyConversationKeys(ctx, conversationID, me.ID)
	if err != nil {
		return proto.ConversationKeys{}, err
	}
	keys := make([]proto.EpochKey, len(rows))
	for i, r := range rows {
		keys[i] = proto.EpochKey{Epoch: r.Epoch, Wrapped: r.Wrapped}
	}
	return proto.ConversationKeys{Current: current, Newest: newest, Keys: keys}, nil
}

// AddConversationKey: a device made the chat's next key and locked it for every member.
func (s *Service) AddConversationKey(ctx context.Context, me db.User, conversationID int64, req proto.NewConversationKey) error {
	if _, err := s.Membership(ctx, me, conversationID); err != nil {
		return err
	}
	members, err := s.DB.MemberKeys(ctx, conversationID)
	if err != nil {
		return err
	}
	rows := make([]db.WrappedFor, 0, len(req.Keys))
	for _, k := range req.Keys {
		if !b64ish(k.Wrapped, 1024) {
			return BadRequest("those keys are not valid")
		}
		var id int64
		for _, m := range members {
			if strings.EqualFold(m.Username, k.Username) {
				id = m.ID
				break
			}
		}
		if id == 0 {
			return Conflict("the chat's members changed; make the key again")
		}
		rows = append(rows, db.WrappedFor{UserID: id, Wrapped: k.Wrapped})
	}
	refused, err := s.DB.AddConversationKey(ctx, conversationID, req.Epoch, rows)
	if err != nil {
		return err
	}
	if refused != "" {
		return Conflict("%s", refused)
	}
	return nil
}

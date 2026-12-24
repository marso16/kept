package service

import (
	"context"
	"crypto/sha256"
	"strings"
	"sync"
	"time"

	"kept/internal/db"
	"kept/internal/proto"
)

// Signed-in devices: a readable name for each session, the list in Profile,
// and signing in a computer from a phone (a QR code or a typed code).
//
// Signing in with the phone: the computer asks for a code (and a secret it
// keeps), shows the code as a QR code and as text, and asks every couple of
// seconds whether it was approved. The phone, already signed in, sees which
// browser is asking and approves; the computer's next ask returns a new
// session. Codes live in memory for a few minutes and work once.

// DeviceLabel is a readable name for the device behind a User-Agent header.
func DeviceLabel(ua string) string {
	has := func(s string) bool { return strings.Contains(ua, s) }
	os := ""
	switch {
	case has("Android"):
		os = "Android"
	case has("iPhone"):
		os = "iPhone"
	case has("iPad"):
		os = "iPad"
	case has("Windows"):
		os = "Windows"
	case has("Mac OS X"), has("Macintosh"):
		os = "Mac"
	case has("CrOS"):
		os = "ChromeOS"
	case has("Linux"):
		os = "Linux"
	}
	// The Android app is a web view: "; wv)" in its User-Agent.
	if has("Android") && has("; wv)") {
		return "Kept app on Android"
	}
	browser := ""
	switch {
	case has("Edg/"):
		browser = "Edge"
	case has("OPR/"):
		browser = "Opera"
	case has("Firefox/"):
		browser = "Firefox"
	case has("Chrome/"):
		browser = "Chrome"
	case has("Safari/"):
		browser = "Safari"
	}
	switch {
	case browser == "" && os == "":
		return "Unknown device"
	case browser == "":
		return "A device on " + os
	case os == "":
		return browser
	default:
		return browser + " on " + os
	}
}

// deviceID: session hashes are long; the first 16 characters name a device well enough.
func deviceID(tokenHash string) string {
	if len(tokenHash) > 16 {
		return tokenHash[:16]
	}
	return tokenHash
}

func (s *Service) Devices(ctx context.Context, a Auth) ([]proto.Device, error) {
	rows, err := s.DB.SessionsOf(ctx, a.User.ID)
	if err != nil {
		return nil, err
	}
	out := make([]proto.Device, len(rows))
	for i, r := range rows {
		label := r.Label
		if label == "" {
			label = "A device"
		}
		out[i] = proto.Device{ID: deviceID(r.TokenHash), Label: label, SignedInAt: r.SignedInAt, LastSeen: r.LastSeen, Current: r.TokenHash == a.TokenHash}
	}
	return out, nil
}

// SignOutDevice signs out one of my devices (not this one: that is "Sign out").
func (s *Service) SignOutDevice(ctx context.Context, a Auth, id string) error {
	rows, err := s.DB.SessionsOf(ctx, a.User.ID)
	if err != nil {
		return err
	}
	for _, r := range rows {
		if deviceID(r.TokenHash) == id && r.TokenHash != a.TokenHash {
			if err := s.DB.DeleteSession(ctx, r.TokenHash); err != nil {
				return err
			}
			s.Hub.SignOutSession(a.User.ID, r.TokenHash)
			return nil
		}
	}
	return NotFound("no such device")
}

// ---------- signing in with the phone ----------

const (
	linkTTL = 3 * time.Minute
	// Most computers waiting at once; more is someone filling memory.
	maxWaiting = 500
	// Wrong codes a signed-in person may type before waiting a while.
	approveFailures = 10
	approveWindow   = 15 * time.Minute
	// No 0/O, 1/I/L: easy to read off a screen and type on a phone.
	codeAlphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
)

// LinkTTLSeconds is how long a computer's code works.
const LinkTTLSeconds = uint64(linkTTL / time.Second)

type waiting struct {
	secretHash string
	// The computer's browser, shown on the phone.
	device string
	// The computer's one-time public key; the code is derived from it.
	publicKey *string
	expires   time.Time
	// Set by the phone: who signs in, and their private key locked for the
	// computer's one-time key.
	approved *db.User
	keyBox   *string
}

type DeviceLinks struct {
	mu   sync.Mutex
	open map[string]*waiting
}

func NewDeviceLinks() *DeviceLinks { return &DeviceLinks{open: map[string]*waiting{}} }

// CodeForKey: the code for a computer's one-time public key. The phone
// derives it too, so it knows the key it locks its private key for is that
// computer's. (Same as codeFor() in frontend/src/crypto.ts.)
func CodeForKey(publicKey string) string {
	sum := sha256.Sum256([]byte(publicKey))
	out := make([]byte, 8)
	for i := range out {
		out[i] = codeAlphabet[int(sum[i])%len(codeAlphabet)]
	}
	return string(out)
}

// normalise compares codes without case, spaces or dashes.
func normalise(code string) string {
	var b strings.Builder
	for _, r := range code {
		switch {
		case r >= 'a' && r <= 'z':
			b.WriteRune(r - 32)
		case r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
			b.WriteRune(r)
		}
	}
	return b.String()
}

// LinkPoll is what the computer's ask finds.
type LinkPoll struct {
	State string // "waiting", "approved" or "gone"
	User  db.User
	// The computer's name, and the private key locked for it.
	Device string
	KeyBox *string
}

// Start makes a new code for a computer; it returns the code and a secret.
// With a one-time public key, the code is derived from it.
func (l *DeviceLinks) Start(device string, publicKey *string) (string, string, error) {
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	for k, w := range l.open {
		if !w.expires.After(now) {
			delete(l.open, k)
		}
	}
	if len(l.open) >= maxWaiting {
		return "", "", ErrTooManyRequests
	}
	var code string
	if publicKey != nil {
		code = CodeForKey(*publicKey)
		if _, taken := l.open[code]; taken {
			return "", "", Conflict("make a new one-time key and try again")
		}
	} else {
		for code == "" || l.open[code] != nil {
			code = RandomString(codeAlphabet, 8)
		}
	}
	secret := NewToken()
	l.open[code] = &waiting{secretHash: HashToken(secret), device: device, publicKey: publicKey, expires: now.Add(linkTTL)}
	return code, secret, nil
}

// Device: which browser is asking (and its one-time key), if the code is
// live and not yet approved.
func (l *DeviceLinks) Device(code string) (string, *string, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	w := l.open[normalise(code)]
	if w == nil || !w.expires.After(time.Now()) || w.approved != nil {
		return "", nil, false
	}
	return w.device, w.publicKey, true
}

func (l *DeviceLinks) Approve(code string, u db.User, keyBox *string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	w := l.open[normalise(code)]
	if w == nil || !w.expires.After(time.Now()) || w.approved != nil {
		return false
	}
	w.approved, w.keyBox = &u, keyBox
	return true
}

func (l *DeviceLinks) Decline(code string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.open, normalise(code))
}

// Poll is the computer asking; an approved code is used up by this.
func (l *DeviceLinks) Poll(code, secret string) LinkPoll {
	code = normalise(code)
	l.mu.Lock()
	defer l.mu.Unlock()
	w := l.open[code]
	if w == nil || w.secretHash != HashToken(secret) {
		return LinkPoll{State: "gone"}
	}
	if !w.expires.After(time.Now()) {
		delete(l.open, code)
		return LinkPoll{State: "gone"}
	}
	if w.approved == nil {
		return LinkPoll{State: "waiting"}
	}
	delete(l.open, code)
	return LinkPoll{State: "approved", User: *w.approved, Device: w.device, KeyBox: w.keyBox}
}

// PeekLink: the phone checks the code before showing "Sign in on this computer?".
func (s *Service) PeekLink(a Auth, code string) (string, *string, error) {
	key := "link:" + itoa(a.User.ID)
	if s.Limiter.IsLimited(key, approveFailures, approveWindow) {
		return "", nil, ErrTooManyRequests
	}
	device, publicKey, ok := s.DeviceLinks.Device(code)
	if !ok {
		s.Limiter.Record(key)
		return "", nil, BadRequest("that code is not right, or it expired. Get a new one on the computer.")
	}
	return device, publicKey, nil
}

func (s *Service) ApproveLink(a Auth, code string, keyBox *string) error {
	_, publicKey, err := s.PeekLink(a, code)
	if err != nil {
		return err
	}
	if publicKey != nil && (keyBox == nil || len(*keyBox) > 4096) {
		return BadRequest("the computer needs your key: update Kept on this phone")
	}
	if !s.DeviceLinks.Approve(code, a.User, keyBox) {
		return BadRequest("that code expired. Get a new one on the computer.")
	}
	s.Log.Info("approved a computer", "username", a.User.Username)
	return nil
}

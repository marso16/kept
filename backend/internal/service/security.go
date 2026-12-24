package service

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"math/big"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"
)

// ---------- passwords ----------
//
// Argon2id with the Rust argon2 crate's defaults (m=19456 KiB, t=2, p=1,
// 32-byte hash, 16-byte salt), in the PHC string format it wrote, so stored
// hashes from the Rust server verify unchanged.

const (
	argonMemory  = 19456
	argonTime    = 2
	argonThreads = 1
	argonKeyLen  = 32
)

// LoginFailures: failed password attempts allowed per username before it is
// locked for a while.
const LoginFailures = 10

const LoginWindow = 15 * time.Minute

// LoginKey is the rate-limit key shared by sign-in and every other password check.
func LoginKey(username string) string { return "login:" + strings.ToLower(username) }

func CheckNewPassword(password string) error {
	if utf8.RuneCountInString(password) < 8 {
		return BadRequest("password must be at least 8 characters")
	}
	return nil
}

var b64 = base64.RawStdEncoding

func HashPassword(password string) (string, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	key := argon2.IDKey([]byte(password), salt, argonTime, argonMemory, argonThreads, argonKeyLen)
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		argon2.Version, argonMemory, argonTime, argonThreads, b64.EncodeToString(salt), b64.EncodeToString(key)), nil
}

// VerifyPassword checks a password against a PHC-format Argon2 hash.
func VerifyPassword(password, hash string) bool {
	parts := strings.Split(hash, "$")
	// "", "argon2id", "v=19", "m=..,t=..,p=..", salt, hash
	if len(parts) != 6 || parts[1] != "argon2id" || parts[2] != "v=19" {
		return false
	}
	var m, t uint32
	var p uint8
	for _, kv := range strings.Split(parts[3], ",") {
		k, v, _ := strings.Cut(kv, "=")
		n, err := strconv.ParseUint(v, 10, 32)
		if err != nil {
			return false
		}
		switch k {
		case "m":
			m = uint32(n)
		case "t":
			t = uint32(n)
		case "p":
			p = uint8(n)
		}
	}
	salt, err := b64.DecodeString(parts[4])
	if err != nil {
		return false
	}
	want, err := b64.DecodeString(parts[5])
	if err != nil || m == 0 || t == 0 || p == 0 {
		return false
	}
	got := argon2.IDKey([]byte(password), salt, t, m, p, uint32(len(want)))
	return subtle.ConstantTimeCompare(got, want) == 1
}

// ---------- tokens and codes ----------

func NewToken() string {
	b := make([]byte, 32)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func HashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func randomIndex(n int) int {
	v, err := rand.Int(rand.Reader, big.NewInt(int64(n)))
	if err != nil {
		panic(err)
	}
	return int(v.Int64())
}

// RandomString picks length characters from alphabet.
func RandomString(alphabet string, length int) string {
	out := make([]byte, length)
	for i := range out {
		out[i] = alphabet[randomIndex(len(alphabet))]
	}
	return string(out)
}

// NewDiscriminator is a random number for the "name.NNNN" handle.
func NewDiscriminator() int16 { return int16(randomIndex(10_000)) }

// NewInviteCode avoids characters that are easy to confuse (0/O, 1/l/I).
func NewInviteCode() string {
	return RandomString("abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789", 10)
}

// ---------- rate limits ----------

// Limiter keeps sliding-window counters in memory, keyed by strings like
// "login:alice". They reset when the server restarts, which is fine for
// abuse protection.
type Limiter struct {
	mu   sync.Mutex
	hits map[string][]time.Time
}

func NewLimiter() *Limiter { return &Limiter{hits: map[string][]time.Time{}} }

// IsLimited: key already reached max hits within window.
func (l *Limiter) IsLimited(key string, max int, window time.Duration) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	times := l.hits[key]
	now := time.Now()
	for len(times) > 0 && now.Sub(times[0]) >= window {
		times = times[1:]
	}
	l.hits[key] = times
	return len(times) >= max
}

func (l *Limiter) Record(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.hits) > 10_000 {
		// Drop counters that have gone quiet so the map cannot grow forever.
		for k, times := range l.hits {
			if len(times) == 0 || time.Since(times[len(times)-1]) >= time.Hour {
				delete(l.hits, k)
			}
		}
	}
	l.hits[key] = append(l.hits[key], time.Now())
}

// Hit records a hit unless the limit is already reached; it returns whether it was allowed.
func (l *Limiter) Hit(key string, max int, window time.Duration) bool {
	if l.IsLimited(key, max, window) {
		return false
	}
	l.Record(key)
	return true
}

// ---------- live connection tickets ----------

// Tickets are single use, for opening a WebSocket from the browser. Browsers
// cannot send headers on the handshake, so the credential goes in the URL,
// where proxies log it; a ticket is worthless once used or after a few
// seconds, unlike the session token it stands in for.
type Tickets struct {
	mu   sync.Mutex
	open map[string]ticket
}

type ticket struct {
	session string
	expires time.Time
}

const ticketTTL = 30 * time.Second

func NewTickets() *Tickets { return &Tickets{open: map[string]ticket{}} }

func (t *Tickets) Issue(sessionHash string) string {
	tok := NewToken()
	now := time.Now()
	t.mu.Lock()
	defer t.mu.Unlock()
	for k, v := range t.open {
		if !v.expires.After(now) {
			delete(t.open, k)
		}
	}
	t.open[HashToken(tok)] = ticket{sessionHash, now.Add(ticketTTL)}
	return tok
}

// Redeem returns the session the ticket was issued for, at most once.
func (t *Tickets) Redeem(tok string) (string, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	key := HashToken(tok)
	v, ok := t.open[key]
	delete(t.open, key)
	if !ok || !v.expires.After(time.Now()) {
		return "", false
	}
	return v.session, true
}

// ---------- signed file links ----------

// LinkSigner makes short-lived signed links to files, so the browser can
// download and show them itself without sending the login token. A fresh key
// per server start: links stop working after a restart, and the app asks
// for new ones.
type LinkSigner struct{ key []byte }

const (
	fileLinkTTL  = 5 * 60  // seconds: long enough to start a download
	thumbLinkTTL = 60 * 60 // thumbnails stay on screen longer and are small
)

func NewLinkSigner() *LinkSigner {
	k := make([]byte, 32)
	rand.Read(k)
	return &LinkSigner{key: k}
}

func (s *LinkSigner) mac(id int64, thumb bool, expires int64) []byte {
	m := hmac.New(sha256.New, s.key)
	fmt.Fprintf(m, "file:%d:%t:%d", id, thumb, expires)
	return m.Sum(nil)
}

// Link is a relative URL the browser can load directly.
func (s *LinkSigner) Link(id int64, thumb bool) string {
	ttl := int64(fileLinkTTL)
	if thumb {
		ttl = thumbLinkTTL
	}
	expires := time.Now().Unix() + ttl
	return fmt.Sprintf("/files/%d?thumb=%t&expires=%d&sig=%s", id, thumb, expires, hex.EncodeToString(s.mac(id, thumb, expires)))
}

// Verify checks the signature (in constant time) and that the link has not expired.
func (s *LinkSigner) Verify(id int64, thumb bool, expires int64, sig string) bool {
	got, err := hex.DecodeString(sig)
	return err == nil && expires >= time.Now().Unix() && hmac.Equal(got, s.mac(id, thumb, expires))
}

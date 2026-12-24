package service

import (
	"bytes"
	"context"
	"crypto"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"

	"kept/internal/db"
)

// Notifications that reach a device even when Kept is closed: Web Push for
// browsers, and Firebase for the Android app. Payloads are encrypted for each
// device, so neither push service can read them.

// B64URL is base64url without padding, as Web Push uses for keys.
func B64URL(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

// The browser push services. The server only ever posts to these, so a
// made-up subscription cannot point it at other (or internal) addresses.
var pushHosts = []string{"fcm.googleapis.com", "push.services.mozilla.com", "push.apple.com", "notify.windows.com"}

func AllowedEndpoint(endpoint string) bool {
	rest, ok := strings.CutPrefix(endpoint, "https://")
	if !ok || len(endpoint) > 2048 {
		return false
	}
	host := rest
	if i := strings.IndexAny(rest, "/?#"); i >= 0 {
		host = rest[:i]
	}
	if strings.ContainsAny(host, ":@") {
		return false
	}
	for _, h := range pushHosts {
		if host == h || strings.HasSuffix(host, "."+h) {
			return true
		}
	}
	return false
}

// GenerateVAPIDKey is a random VAPID private key, for `server gen-vapid`.
func GenerateVAPIDKey() string {
	for {
		b := make([]byte, 32)
		rand.Read(b)
		// Almost every 32 random bytes is a valid P-256 key; retry the rare miss.
		if _, err := ecdh.P256().NewPrivateKey(b); err == nil {
			return B64URL(b)
		}
	}
}

// Notification is what devices show.
type Notification struct {
	Title string `json:"title"`
	Body  string `json:"body"`
	// Notifications with the same tag replace each other (one per chat).
	Tag string `json:"tag"`
	// Opened when the notification is clicked.
	URL string `json:"url"`
	// A sealed message, for browsers to open and show (after Prefix, such as
	// "ana: " in groups) instead of Body. Never sent to the app.
	Sealed *string `json:"sealed,omitempty"`
	Prefix *string `json:"prefix,omitempty"`
}

type WebPush struct {
	private, public string
	subject         string
}

// NewWebPushFromEnv reads VAPID_PRIVATE_KEY (from `server gen-vapid`) and
// VAPID_SUBJECT (defaults to https://HOST). No key means push is off (nil).
func NewWebPushFromEnv() (*WebPush, error) {
	key := strings.TrimSpace(os.Getenv("VAPID_PRIVATE_KEY"))
	if key == "" {
		return nil, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(key, "="))
	if err != nil {
		return nil, fmt.Errorf("VAPID_PRIVATE_KEY is not valid: %w", err)
	}
	priv, err := ecdh.P256().NewPrivateKey(raw)
	if err != nil {
		return nil, fmt.Errorf("VAPID_PRIVATE_KEY is not valid: %w", err)
	}
	subject := strings.TrimSpace(os.Getenv("VAPID_SUBJECT"))
	if subject == "" {
		host := strings.TrimSpace(os.Getenv("HOST"))
		if host == "" {
			return nil, errors.New("set VAPID_SUBJECT (e.g. mailto:you@example.com) or HOST")
		}
		subject = "https://" + host
	}
	return &WebPush{private: B64URL(raw), public: B64URL(priv.PublicKey().Bytes()), subject: subject}, nil
}

func (p *WebPush) PublicKey() string { return p.public }

// send returns false when the browser unsubscribed; forget that subscription.
func (p *WebPush) send(ctx context.Context, t db.PushTarget, payload []byte) (bool, error) {
	// The library adds "mailto:" to anything that is not an https URL.
	subscriber := strings.TrimPrefix(p.subject, "mailto:")
	res, err := webpush.SendNotificationWithContext(ctx, payload,
		&webpush.Subscription{Endpoint: t.Endpoint, Keys: webpush.Keys{P256dh: t.P256dh, Auth: t.Auth}},
		&webpush.Options{
			Subscriber: subscriber, VAPIDPublicKey: p.public, VAPIDPrivateKey: p.private,
			TTL: 24 * 60 * 60, Urgency: webpush.UrgencyHigh,
		})
	if err != nil {
		return true, err
	}
	defer res.Body.Close()
	io.Copy(io.Discard, res.Body)
	switch {
	case res.StatusCode >= 200 && res.StatusCode < 300:
		return true, nil
	case res.StatusCode == 404 || res.StatusCode == 410:
		return false, nil
	default:
		return true, fmt.Errorf("push service answered HTTP %d", res.StatusCode)
	}
}

// Notify sends note to every device of users that turned notifications on,
// in the background. Browsers and the app skip it if Kept is already on screen.
func (s *Service) Notify(users []int64, note Notification) {
	if len(users) == 0 {
		return
	}
	payload, _ := json.Marshal(note)
	// The app cannot open sealed text in the background (and FCM payloads are small).
	app := note
	app.Sealed, app.Prefix = nil, nil
	appPayload, _ := json.Marshal(app)
	s.NotifyApp(users, appPayload)
	s.notifyWeb(users, payload)
}

// NotifyApp sends payload (JSON) to the Android app devices of users,
// encrypted for each. The app shows messages, rings for calls, and stops
// ringing on a call's end.
func (s *Service) NotifyApp(users []int64, payload []byte) {
	if s.FCM == nil || len(users) == 0 {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		devices, err := s.DB.AppTargets(ctx, users)
		if err != nil {
			s.Log.Warn("loading app devices", "err", err)
			return
		}
		for _, d := range devices {
			live, err := s.FCM.Send(ctx, d.Token, d.Key, payload)
			switch {
			case err != nil:
				s.Log.Warn("app notification", "user", d.UserID, "err", err)
			case !live:
				if err := s.DB.ForgetAppToken(ctx, d.Token); err != nil {
					s.Log.Warn("forgetting app device", "err", err)
				}
			}
		}
	}()
}

func (s *Service) notifyWeb(users []int64, payload []byte) {
	if s.Push == nil {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		targets, err := s.DB.PushTargets(ctx, users)
		if err != nil {
			s.Log.Warn("loading push subscriptions", "err", err)
			return
		}
		for _, t := range targets {
			live, err := s.Push.send(ctx, t, payload)
			switch {
			case err != nil:
				s.Log.Warn("push", "user", t.UserID, "err", err)
			case !live:
				if err := s.DB.ForgetPushEndpoint(ctx, t.Endpoint); err != nil {
					s.Log.Warn("forgetting push subscription", "err", err)
				}
			}
		}
	}()
}

// ---------- Firebase, for the Android app ----------
//
// Each app device registers a random key of its own. The notification is
// encrypted with it (AES-256-GCM) and sent as data only; the app decrypts
// and shows it. Google carries the message but cannot read it.

const fcmScope = "https://www.googleapis.com/auth/firebase.messaging"

type FCM struct {
	projectID   string
	clientEmail string
	key         *rsa.PrivateKey
	tokenURI    string
	http        *http.Client

	mu          sync.Mutex
	accessToken string
	until       time.Time
}

// NewFCMFromEnv reads the service account file named by FCM_SERVICE_ACCOUNT.
// No setting means the app gets no notifications (nil).
func NewFCMFromEnv() (*FCM, error) {
	path := strings.TrimSpace(os.Getenv("FCM_SERVICE_ACCOUNT"))
	if path == "" {
		return nil, nil
	}
	text, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("reading FCM_SERVICE_ACCOUNT (%s): %w", path, err)
	}
	var account struct {
		ProjectID   string `json:"project_id"`
		ClientEmail string `json:"client_email"`
		PrivateKey  string `json:"private_key"`
		TokenURI    string `json:"token_uri"`
	}
	if err := json.Unmarshal(text, &account); err != nil {
		return nil, fmt.Errorf("FCM_SERVICE_ACCOUNT is not a service account file: %w", err)
	}
	block, _ := pem.Decode([]byte(account.PrivateKey))
	if block == nil {
		return nil, errors.New("the service account's private key is not PEM")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("the service account's private key: %w", err)
	}
	key, ok := parsed.(*rsa.PrivateKey)
	if !ok {
		return nil, errors.New("the service account's private key is not RSA")
	}
	if !strings.HasPrefix(account.TokenURI, "https://oauth2.googleapis.com/") {
		return nil, errors.New("unexpected token_uri in the service account file")
	}
	return &FCM{projectID: account.ProjectID, clientEmail: account.ClientEmail, key: key,
		tokenURI: account.TokenURI, http: &http.Client{Timeout: 30 * time.Second}}, nil
}

// token is a short-lived token for the FCM API, from a JWT signed with the
// service account's key. Kept until a few minutes before it expires.
func (f *FCM) token(ctx context.Context) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.accessToken != "" && time.Now().Before(f.until) {
		return f.accessToken, nil
	}
	now := time.Now().Unix()
	header := B64URL([]byte(`{"alg":"RS256","typ":"JWT"}`))
	claims, _ := json.Marshal(map[string]any{
		"iss": f.clientEmail, "scope": fcmScope, "aud": f.tokenURI, "iat": now, "exp": now + 3600,
	})
	unsigned := header + "." + B64URL(claims)
	digest := sha256.Sum256([]byte(unsigned))
	sig, err := rsa.SignPKCS1v15(rand.Reader, f.key, crypto.SHA256, digest[:])
	if err != nil {
		return "", err
	}
	form := url.Values{
		"grant_type": {"urn:ietf:params:oauth:grant-type:jwt-bearer"},
		"assertion":  {unsigned + "." + B64URL(sig)},
	}
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, f.tokenURI, strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := f.http.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	text, _ := io.ReadAll(res.Body)
	if res.StatusCode/100 != 2 {
		return "", fmt.Errorf("Google refused the service account (HTTP %d): %s", res.StatusCode, text)
	}
	var granted struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int64  `json:"expires_in"`
	}
	if err := json.Unmarshal(text, &granted); err != nil {
		return "", err
	}
	f.accessToken = granted.AccessToken
	f.until = time.Now().Add(time.Duration(max(granted.ExpiresIn-300, 0)) * time.Second)
	return f.accessToken, nil
}

// Check fails unless Google accepts the service account (for `server fcm-check`).
func (f *FCM) Check(ctx context.Context) error {
	_, err := f.token(ctx)
	return err
}

// Send sends payload encrypted for one device. false means the app was
// uninstalled or its token replaced; forget that device.
func (f *FCM) Send(ctx context.Context, token string, key, payload []byte) (bool, error) {
	nonce, sealed, err := SealForApp(key, payload)
	if err != nil {
		return true, err
	}
	message, _ := json.Marshal(map[string]any{"message": map[string]any{
		"token": token,
		// Data only: the app shows it after decrypting.
		"data":    map[string]string{"v": "1", "n": nonce, "c": sealed},
		"android": map[string]string{"priority": "HIGH", "ttl": "86400s"},
	}})
	access, err := f.token(ctx)
	if err != nil {
		return true, err
	}
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost,
		"https://fcm.googleapis.com/v1/projects/"+f.projectID+"/messages:send", bytes.NewReader(message))
	req.Header.Set("Authorization", "Bearer "+access)
	req.Header.Set("Content-Type", "application/json")
	res, err := f.http.Do(req)
	if err != nil {
		return true, err
	}
	defer res.Body.Close()
	if res.StatusCode/100 == 2 {
		io.Copy(io.Discard, res.Body)
		return true, nil
	}
	text, _ := io.ReadAll(res.Body)
	body := string(text)
	// Gone for good: the app was removed or got a new token.
	if res.StatusCode == 404 || strings.Contains(body, "UNREGISTERED") ||
		(res.StatusCode == 400 && strings.Contains(body, "registration token")) {
		return false, nil
	}
	if res.StatusCode == 401 {
		f.mu.Lock()
		f.accessToken = ""
		f.mu.Unlock()
	}
	return true, fmt.Errorf("FCM answered HTTP %d: %s", res.StatusCode, body)
}

// SealForApp is AES-256-GCM with a random nonce. It returns the nonce and the
// ciphertext followed by its tag (what Java's "AES/GCM/NoPadding" expects), base64url.
func SealForApp(key, plain []byte) (string, string, error) {
	if len(key) != 32 {
		return "", "", errors.New("app device keys are 32 bytes")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", "", err
	}
	nonce := make([]byte, 12)
	rand.Read(nonce)
	return B64URL(nonce), B64URL(gcm.Seal(nil, nonce, plain, nil)), nil
}

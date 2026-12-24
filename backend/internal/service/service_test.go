package service

import (
	"bytes"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"kept/internal/db"
)

// ---------- calm ----------

func quiet(t *testing.T, start, end, tz string) db.QuietRow {
	t.Helper()
	s, ok1 := ParseHHMM(start)
	e, ok2 := ParseHHMM(end)
	if !ok1 || !ok2 {
		t.Fatal("bad time")
	}
	return db.QuietRow{UserID: 1, QuietEnabled: true, QuietStart: s, QuietEnd: e, Timezone: tz, DigestTime: 1080}
}

func utc(t *testing.T, s string) int64 {
	t.Helper()
	ts, err := time.Parse(time.RFC3339, s)
	if err != nil {
		t.Fatal(err)
	}
	return ts.UnixMilli()
}

func TestTimesParseAndFormat(t *testing.T) {
	for in, want := range map[string]int16{"22:00": 1320, "7:05": 425} {
		if got, ok := ParseHHMM(in); !ok || got != want {
			t.Errorf("%s: %d %v", in, got, ok)
		}
	}
	for _, bad := range []string{"24:00", "12:60", "noon"} {
		if _, ok := ParseHHMM(bad); ok {
			t.Errorf("%s parsed", bad)
		}
	}
	if FormatHHMM(425) != "07:05" {
		t.Error(FormatHHMM(425))
	}
}

func TestQuietHoursWrapPastMidnight(t *testing.T) {
	q := quiet(t, "22:00", "07:00", "UTC")
	cases := map[string]bool{
		"2026-10-23T23:30:00Z": true, "2026-10-24T06:59:00Z": true,
		"2026-10-24T07:00:00Z": false, "2026-10-24T12:00:00Z": false,
	}
	for at, want := range cases {
		if IsQuiet(q, utc(t, at)) != want {
			t.Errorf("%s: want %v", at, want)
		}
	}
}

func TestQuietHoursUseTheUsersTimezone(t *testing.T) {
	// 20:30 UTC is 23:30 in Beirut (UTC+3 in October).
	q := quiet(t, "22:00", "07:00", "Asia/Beirut")
	if !IsQuiet(q, utc(t, "2026-10-23T20:30:00Z")) || IsQuiet(q, utc(t, "2026-10-23T12:00:00Z")) {
		t.Error("wrong time zone handling")
	}
}

func TestTheDigestIsDueOnceADayAfterItsTime(t *testing.T) {
	// 18:00 in Beirut is 15:00 UTC in October.
	q := quiet(t, "22:00", "07:00", "Asia/Beirut")
	q.DigestEnabled = true
	due := func(at string) (int64, bool) { return DigestDue(q, utc(t, at)) }
	if _, ok := due("2026-10-24T14:59:00Z"); ok {
		t.Error("due too early")
	}
	if m, ok := due("2026-10-24T15:01:00Z"); !ok || m != utc(t, "2026-10-24T15:00:00Z") {
		t.Error("not due after its time", m, ok)
	}
	sent := utc(t, "2026-10-24T15:01:00Z")
	q.DigestSentAt = &sent
	if _, ok := due("2026-10-24T18:00:00Z"); ok {
		t.Error("due twice in a day")
	}
	// The next day it is due again at 18:00 local, though the clocks went
	// back overnight (Beirut is UTC+2 from October 25).
	if _, ok := due("2026-10-25T15:30:00Z"); ok {
		t.Error("due at the old offset")
	}
	if m, ok := due("2026-10-25T16:30:00Z"); !ok || m != utc(t, "2026-10-25T16:00:00Z") {
		t.Error("not due after the clock change", m, ok)
	}
	q.DigestEnabled = false
	if _, ok := due("2026-10-25T16:30:00Z"); ok {
		t.Error("due while off")
	}
}

func TestAPauseIsQuietEvenOutsideQuietHours(t *testing.T) {
	q := quiet(t, "22:00", "07:00", "UTC")
	noon := utc(t, "2026-10-24T12:00:00Z")
	until := noon + 60_000
	q.QuietUntil = &until
	if !IsQuiet(q, noon) {
		t.Error("pause not quiet")
	}
	until = noon - 1
	if IsQuiet(q, noon) {
		t.Error("ended pause still quiet")
	}
}

// ---------- backups ----------

func backupKey(date string) string { return backupPrefix + "kept-" + date + "T0330Z.dump" }

func TestKeepsAWeekOfDailiesAndFourWeeklies(t *testing.T) {
	start := time.Date(2026, 8, 1, 0, 0, 0, 0, time.UTC)
	var keys []string
	for d := 0; d < 60; d++ {
		keys = append(keys, backupKey(start.AddDate(0, 0, d).Format("2006-01-02")))
	}
	prune := map[string]bool{}
	for _, k := range toPrune(keys) {
		prune[k] = true
	}
	if kept := len(keys) - len(prune); kept != keepDaily+keepWeekly {
		t.Errorf("kept %d", kept)
	}
	for _, k := range keys[53:] {
		if prune[k] {
			t.Error("pruned a recent one:", k)
		}
	}
	if len(toPrune([]string{"backups/notes.txt"})) != 0 {
		t.Error("touched another file")
	}
}

func TestEncryptedBackupsOpenWithTheKeyOnly(t *testing.T) {
	key := bytes.Repeat([]byte{7}, 32)
	dump := []byte("PGDMP the database")
	sealed, err := sealBackup(key, dump)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(sealed, backupMagic) || bytes.Contains(sealed, []byte("PGDMP")) {
		t.Error("not sealed")
	}
	with := func(k []byte) func() ([]byte, error) { return func() ([]byte, error) { return k, nil } }
	if got, err := openBackup(with(key), sealed); err != nil || !bytes.Equal(got, dump) {
		t.Error("does not open", err)
	}
	if _, err := openBackup(with(bytes.Repeat([]byte{8}, 32)), sealed); err == nil {
		t.Error("opened with the wrong key")
	}
	changed := append([]byte{}, sealed...)
	changed[len(changed)-1] ^= 1
	if _, err := openBackup(with(key), changed); err == nil {
		t.Error("opened after a change")
	}
	// Older, plain dumps still restore, without needing a key.
	noKey := func() ([]byte, error) { return nil, errors.New("no key") }
	if got, err := openBackup(noKey, dump); err != nil || !bytes.Equal(got, dump) {
		t.Error("plain dump", err)
	}
}

func TestEncryptedNamesKeepTheirDate(t *testing.T) {
	d, ok := backupDate(backupPrefix + "kept-2026-10-26T0330Z.dump.enc")
	if !ok || d.Format("2006-01-02") != "2026-10-26" {
		t.Error(d, ok)
	}
}

func TestSeveralBackupsADayKeepTheNewestOfEachDay(t *testing.T) {
	var keys []string
	for _, ts := range []string{"2026-10-20T0330Z", "2026-10-21T0330Z", "2026-10-21T1200Z", "2026-10-21T1800Z", "2026-10-22T0330Z"} {
		keys = append(keys, backupPrefix+"kept-"+ts+".dump.enc")
	}
	prune := toPrune(keys)
	if len(prune) != 2 {
		t.Fatal(prune)
	}
	for _, k := range prune {
		if !strings.Contains(k, "2026-10-21T") || strings.Contains(k, "1800Z") {
			t.Error("pruned", k)
		}
	}
	if len(toPrune([]string{backupPrefix + "saved/kept-2026-01-01T0000Z.dump.enc"})) != 0 {
		t.Error("touched a saved backup")
	}
}

func TestFewBackupsAreAllKept(t *testing.T) {
	if p := toPrune([]string{backupKey("2026-10-20"), backupKey("2026-10-21"), backupKey("2026-10-22")}); len(p) != 0 {
		t.Error(p)
	}
}

// ---------- links, tickets, limits ----------

func linkParts(t *testing.T, link string) (int64, string) {
	t.Helper()
	var expires int64
	var sig string
	_, query, _ := strings.Cut(link, "?")
	for _, kv := range strings.Split(query, "&") {
		switch k, v, _ := strings.Cut(kv, "="); k {
		case "expires":
			fmt.Sscan(v, &expires)
		case "sig":
			sig = v
		}
	}
	return expires, sig
}

func TestLinksVerifyOnlyForTheSameFile(t *testing.T) {
	s := NewLinkSigner()
	expires, sig := linkParts(t, s.Link(7, false))
	if !s.Verify(7, false, expires, sig) {
		t.Fatal("own link refused")
	}
	if s.Verify(8, false, expires, sig) || s.Verify(7, true, expires, sig) ||
		s.Verify(7, false, expires+1, sig) || s.Verify(7, false, expires, "zz") ||
		NewLinkSigner().Verify(7, false, expires, sig) {
		t.Error("a wrong link verified")
	}
}

func TestExpiredLinksFail(t *testing.T) {
	s := NewLinkSigner()
	past := time.Now().Unix() - 1
	sig := fmt.Sprintf("%x", s.mac(1, false, past))
	if s.Verify(1, false, past, sig) {
		t.Error("expired link verified")
	}
}

func TestTicketsWorkOnce(t *testing.T) {
	tk := NewTickets()
	ticket := tk.Issue("session-a")
	if s, ok := tk.Redeem(ticket); !ok || s != "session-a" {
		t.Error("first redeem", s, ok)
	}
	if _, ok := tk.Redeem(ticket); ok {
		t.Error("redeemed twice")
	}
	if _, ok := tk.Redeem("made-up"); ok {
		t.Error("made-up ticket")
	}
}

func TestLimiterAllowsUpToMaxWithinTheWindow(t *testing.T) {
	l := NewLimiter()
	if !l.Hit("k", 2, time.Minute) || !l.Hit("k", 2, time.Minute) || l.Hit("k", 2, time.Minute) || !l.Hit("other", 2, time.Minute) {
		t.Error("wrong limiting")
	}
}

func TestLimiterOldHitsExpire(t *testing.T) {
	l := NewLimiter()
	l.Hit("k", 1, 20*time.Millisecond)
	time.Sleep(30 * time.Millisecond)
	if !l.Hit("k", 1, 20*time.Millisecond) {
		t.Error("old hit still counted")
	}
}

func TestPasswordsHashAndVerify(t *testing.T) {
	hash, err := HashPassword("correct horse")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(hash, "$argon2id$v=19$m=19456,t=2,p=1$") {
		t.Error(hash)
	}
	if !VerifyPassword("correct horse", hash) || VerifyPassword("wrong", hash) || VerifyPassword("x", "not a hash") {
		t.Error("verify")
	}
}

// ---------- search, chat, devices ----------

func TestQueriesKeepOnlyWords(t *testing.T) {
	cases := map[string]string{
		"Hello world":  "hello:* & world:*",
		"it's 8pm!":    "it:* & s:* & 8pm:*",
		"مرحبا":        "مرحبا:*",
		"a & b | !c:*": "a:* & b:* & c:*",
	}
	for in, want := range cases {
		if got, ok := ToTsquery(in); !ok || got != want {
			t.Errorf("%q: %q %v", in, got, ok)
		}
	}
	for _, none := range []string{"x", "  ...  "} {
		if _, ok := ToTsquery(none); ok {
			t.Errorf("%q gave a query", none)
		}
	}
}

func TestMentionsMatchMembersAsWholeWords(t *testing.T) {
	members := []db.User{{ID: 1, Username: "Sam"}, {ID: 2, Username: "lea_k"}, {ID: 3, Username: "me"}}
	cases := map[string][]int64{
		"hi @sam and @LEA_K!":   {1, 2},
		"mail sam@sam.com":      nil,
		"@samuel @nobody":       nil,
		"@me talking to myself": nil,
		"@everyone dinner?":     {1, 2},
	}
	for body, want := range cases {
		got := Mentioned(body, members, 3)
		if len(got) != len(want) || (len(want) > 0 && !reflect.DeepEqual(got, want)) {
			t.Errorf("%q: %v", body, got)
		}
	}
}

func TestReactionsMustBeEmoji(t *testing.T) {
	for _, good := range []string{"👍", "❤️", "👨‍👩‍👧", "🇱🇧", "🙏🏽"} {
		if !validEmoji(good) {
			t.Error("refused", good)
		}
	}
	for _, bad := range []string{"", "a", "lol", "👍 nice", "<b>", "\a"} {
		if validEmoji(bad) {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestLabelsNameTheBrowserAndSystem(t *testing.T) {
	cases := map[string]string{
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36":                             "Chrome on Windows",
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1": "Safari on iPhone",
		"Mozilla/5.0 (Linux; Android 15; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36":       "Kept app on Android",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 Edg/130.0":             "Edge on Mac",
		"Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0":                                                                  "Firefox on Linux",
		"": "Unknown device",
	}
	for ua, want := range cases {
		if got := DeviceLabel(ua); got != want {
			t.Errorf("%q: %q", ua, got)
		}
	}
}

func TestACodeSignsInOnceAndOnlyWithTheSecret(t *testing.T) {
	l := NewDeviceLinks()
	code, secret, err := l.Start("Chrome on Windows", nil)
	if err != nil {
		t.Fatal(err)
	}
	if l.Poll(code, secret).State != "waiting" || l.Poll(code, "wrong").State != "gone" {
		t.Error("poll before approval")
	}
	typed := strings.ToLower(code[:4] + "-" + code[4:])
	if d, _, ok := l.Device(typed); !ok || d != "Chrome on Windows" {
		t.Error("typed code not found")
	}
	me := db.User{ID: 1, Username: "ana"}
	box := "box"
	if !l.Approve(typed, me, &box) || l.Approve(code, me, nil) {
		t.Error("approve")
	}
	if _, _, ok := l.Device(code); ok {
		t.Error("approved code still listed")
	}
	if p := l.Poll(code, secret); p.State != "approved" || p.User.ID != 1 || p.KeyBox == nil || *p.KeyBox != "box" {
		t.Error("approved poll", p)
	}
	if l.Poll(code, secret).State != "gone" {
		t.Error("signed in twice")
	}
}

func TestAOneTimeKeyDecidesTheCode(t *testing.T) {
	l := NewDeviceLinks()
	key := "the-key"
	code, _, err := l.Start("Edge", &key)
	if err != nil {
		t.Fatal(err)
	}
	if code != CodeForKey(key) || len(code) != 8 {
		t.Error(code)
	}
	if _, _, err := l.Start("Edge", &key); err == nil {
		t.Error("same key twice")
	}
	if _, pk, _ := l.Device(code); pk == nil || *pk != key {
		t.Error("key not kept")
	}
}

func TestCodesMatchTheWebApp(t *testing.T) {
	// codeFor("the-key") in frontend/src/crypto.ts gives the same.
	if c := CodeForKey("the-key"); c != "VGDVWYFM" {
		t.Error(c)
	}
}

func TestADeclinedCodeIsGone(t *testing.T) {
	l := NewDeviceLinks()
	code, secret, _ := l.Start("Firefox", nil)
	l.Decline(code)
	if l.Poll(code, secret).State != "gone" {
		t.Error("declined code still works")
	}
}

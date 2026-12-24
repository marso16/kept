package proto

import (
	"strings"
	"testing"
)

func TestSealedTarget(t *testing.T) {
	c, e, ok := SealedTarget("kx1:42:3:abc-_:DEF")
	if !ok || c != 42 || e != 3 {
		t.Fatal(c, e, ok)
	}
	for _, bad := range []string{"hello", "kx1:42:3:abc", "kx1:x:3:a:b", "kx1:1:2::b", "kx1:1:2:a:b+c"} {
		if _, _, ok := SealedTarget(bad); ok {
			t.Fatalf("%q must not be sealed", bad)
		}
	}
}

func TestListsGoOutAsLists(t *testing.T) {
	out, err := MarshalLists(Message{ID: 1})
	if err != nil {
		t.Fatal(err)
	}
	s := string(out)
	for _, want := range []string{`"attachments":[]`, `"reactions":[]`, `"reply_to":null`, `"edited_at":null`} {
		if !strings.Contains(s, want) {
			t.Fatalf("%s lacks %s", s, want)
		}
	}
	// Left out when empty, as the Rust server did.
	for _, gone := range []string{"fade_at", "kept_by", "poll", "location", "client_key"} {
		if strings.Contains(s, `"`+gone+`"`) {
			t.Fatalf("%s must leave out %s", s, gone)
		}
	}
}

func TestWaveformIsNumbers(t *testing.T) {
	out, _ := MarshalLists(Voice{DurationMs: 900, Waveform: []int{0, 128, 255}})
	if string(out) != `{"duration_ms":900,"waveform":[0,128,255]}` {
		t.Fatal(string(out))
	}
}

func TestServerEventsCarryTheirType(t *testing.T) {
	cases := map[string]ServerEvent{
		`{"type":"contacts_changed"}`:                            EvContactsChanged(),
		`{"type":"conversation_changed","id":7}`:                 EvConversationChanged(7),
		`{"type":"messages_faded","conversation_id":1,"ids":[]}`: EvMessagesFaded(1, nil),
	}
	for want, ev := range cases {
		out, err := MarshalLists(ev)
		if err != nil || string(out) != want {
			t.Fatalf("got %s, want %s (%v)", out, want, err)
		}
	}
	out, _ := MarshalLists(EvMessage(Message{ID: 5, From: "ana"}))
	if !strings.HasPrefix(string(out), `{"type":"message","id":5,`) || !strings.Contains(string(out), `"attachments":[]`) {
		t.Fatal(string(out))
	}
}

func TestClientEventsNeedTheirFields(t *testing.T) {
	ev, err := ParseClientEvent([]byte(`{"type":"send","conversation_id":3,"body":"kx1:3:1:a:b"}`))
	if err != nil || ev.ConversationID != 3 {
		t.Fatal(ev, err)
	}
	if _, err := ParseClientEvent([]byte(`{"type":"send"}`)); err == nil {
		t.Fatal("send without a conversation")
	}
	if _, err := ParseClientEvent([]byte(`{"type":"nonsense"}`)); err == nil {
		t.Fatal("unknown type")
	}
}

// Package proto holds what goes over the wire between Kept's server and its
// apps: request and response bodies, and the events of the live connection.
// Field names and shapes are the contract with the web and Android apps; do
// not rename them.
//
// Conventions: an optional field is a pointer. `omitempty` marks fields left
// out when empty; every other optional field is sent as null. Lists are
// always sent as lists (see app.writeJSON), never as null.
package proto

import (
	"encoding/json"
	"strconv"
	"strings"
)

const MaxBodyChars = 4000

// SealedPrefix starts sealed (end-to-end encrypted) text:
// `kx1:<conversation id>:<key epoch>:<nonce>:<ciphertext>` (base64url).
const SealedPrefix = "kx1:"

// MaxSealedChars: sealed text is longer than the words in it (and carries file keys).
const MaxSealedChars = 64_000

// SealedTarget says where sealed text belongs: conversation id and key epoch.
func SealedTarget(text string) (conversation int64, epoch int32, ok bool) {
	rest, found := strings.CutPrefix(text, SealedPrefix)
	if !found {
		return 0, 0, false
	}
	parts := strings.SplitN(rest, ":", 4)
	if len(parts) != 4 {
		return 0, 0, false
	}
	c, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil {
		return 0, 0, false
	}
	e, err := strconv.ParseInt(parts[1], 10, 32)
	if err != nil {
		return 0, 0, false
	}
	b64 := func(s string) bool {
		if s == "" {
			return false
		}
		for i := 0; i < len(s); i++ {
			b := s[i]
			if !(b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || b == '-' || b == '_') {
				return false
			}
		}
		return true
	}
	if !b64(parts[2]) || !b64(parts[3]) {
		return 0, 0, false
	}
	return c, int32(e), true
}

// ---------- keys and accounts ----------

// AccountKeys are an account's keys as the device made them: the private key
// only ever arrives locked, with the password and with each recovery code.
type AccountKeys struct {
	Salt      string        `json:"salt"`
	PublicKey string        `json:"public_key"`
	KeyBox    string        `json:"key_box"`
	Recovery  []RecoveryKey `json:"recovery"`
}

// RecoveryKey is one recovery code as the server knows it: a verifier derived
// from the code (never the code itself) and the private key locked with it.
type RecoveryKey struct {
	Verifier string `json:"verifier"`
	KeyBox   string `json:"key_box"`
}

// Prelogin says how this account's password is turned into keys.
type Prelogin struct {
	// "legacy" (the password is sent as typed) or "v1".
	Kdf  string `json:"kdf"`
	Salt string `json:"salt"`
}

// KeySetup: an older account getting its keys.
type KeySetup struct {
	Password    string      `json:"password"`
	NewPassword string      `json:"new_password"`
	Keys        AccountKeys `json:"keys"`
}

type MyKey struct {
	Kdf       string  `json:"kdf"`
	Salt      *string `json:"salt"`
	PublicKey *string `json:"public_key"`
	KeyBox    *string `json:"key_box"`
}

type PublicKey struct {
	Username  string  `json:"username"`
	PublicKey *string `json:"public_key"`
}

// ConversationKeys: a chat's keys as I can open them.
type ConversationKeys struct {
	// The epoch new messages must use; nil: a new one must be made.
	Current *int32 `json:"current"`
	// The newest epoch made so far (0: none).
	Newest int32      `json:"newest"`
	Keys   []EpochKey `json:"keys"`
}

type EpochKey struct {
	Epoch   int32  `json:"epoch"`
	Wrapped string `json:"wrapped"`
}

type NewConversationKey struct {
	Epoch int32       `json:"epoch"`
	Keys  []MemberKey `json:"keys"`
}

type MemberKey struct {
	Username string `json:"username"`
	Wrapped  string `json:"wrapped"`
}

type RecoverKeyRequest struct {
	Username string `json:"username"`
	// The verifier derived from the code.
	Code string `json:"code"`
}

type RecoverKey struct {
	KeyBox string  `json:"key_box"`
	Salt   *string `json:"salt"`
}

type Credentials struct {
	Username string       `json:"username"`
	Password string       `json:"password"`
	Keys     *AccountKeys `json:"keys"`
}

type AuthResponse struct {
	Token         string   `json:"token"`
	Username      string   `json:"username"`
	RecoveryCodes []string `json:"recovery_codes,omitempty"`
	KeyBox        *string  `json:"key_box,omitempty"`
	Salt          *string  `json:"salt,omitempty"`
	NeedsKeys     bool     `json:"needs_keys,omitempty"`
}

type Recover struct {
	Username    string  `json:"username"`
	Code        string  `json:"code"`
	NewPassword string  `json:"new_password"`
	Salt        *string `json:"salt"`
	KeyBox      *string `json:"key_box"`
}

type RecoveryStatus struct {
	Left int64 `json:"left"`
}

type NewRecoveryCodes struct {
	Password string        `json:"password"`
	Codes    []RecoveryKey `json:"codes"`
}

type RecoveryCodes struct {
	Codes []string `json:"codes"`
}

type ErrorBody struct {
	Error string `json:"error"`
}

// ---------- messages ----------

type Message struct {
	ID             int64         `json:"id"`
	ConversationID int64         `json:"conversation_id"`
	From           string        `json:"from"`
	Body           string        `json:"body"`
	SentAt         int64         `json:"sent_at"`
	ReplyTo        *ReplyPreview `json:"reply_to"`
	EditedAt       *int64        `json:"edited_at"`
	Deleted        bool          `json:"deleted"`
	Attachments    []Attachment  `json:"attachments"`
	Reactions      []Reaction    `json:"reactions"`
	FadeAt         *int64        `json:"fade_at,omitempty"`
	Kept           bool          `json:"kept"`
	KeptBy         *string       `json:"kept_by,omitempty"`
	Pinned         bool          `json:"pinned"`
	PinnedBy       *string       `json:"pinned_by,omitempty"`
	Poll           *Poll         `json:"poll,omitempty"`
	Location       *Location     `json:"location,omitempty"`
	ClientKey      *string       `json:"client_key,omitempty"`
}

const MaxPins = 5

const (
	PollKindPoll = "poll"
	PollKindList = "list"
)

// Location: where it is travels sealed in the message body.
type Location struct {
	LiveUntil *int64 `json:"live_until,omitempty"`
	UpdatedAt int64  `json:"updated_at"`
}

type ShareLocation struct {
	Body        string  `json:"body"`
	LiveMinutes *uint32 `json:"live_minutes"`
}

type MoveLocation struct {
	Body string `json:"body"`
}

type Poll struct {
	ID       int64      `json:"id"`
	Kind     string     `json:"kind"`
	Multiple bool       `json:"multiple"`
	Closed   bool       `json:"closed"`
	Items    []PollItem `json:"items"`
}

type PollItem struct {
	ID      int64    `json:"id"`
	Text    string   `json:"text"`
	AddedBy *string  `json:"added_by"`
	Votes   []string `json:"votes"`
	DoneBy  *string  `json:"done_by"`
}

type NewPoll struct {
	Kind     string   `json:"kind"`
	Question string   `json:"question"`
	Items    []string `json:"items"`
	Multiple bool     `json:"multiple"`
}

type Vote struct {
	Items []int64 `json:"items"`
}

type NewItem struct {
	Text string `json:"text"`
}

type SetDone struct {
	Done bool `json:"done"`
}

const (
	MaxQuestionChars = 300
	MaxItemChars     = 200
	MaxPollOptions   = 12
	MaxListItems     = 100
)

type ScheduledMessage struct {
	ID             int64         `json:"id"`
	ConversationID int64         `json:"conversation_id"`
	Body           string        `json:"body"`
	ReplyTo        *ReplyPreview `json:"reply_to"`
	SendAt         int64         `json:"send_at"`
	CreatedAt      int64         `json:"created_at"`
}

type ScheduleRequest struct {
	Body    string `json:"body"`
	ReplyTo *int64 `json:"reply_to"`
	SendAt  int64  `json:"send_at"`
}

const MaxScheduled = 50

// FadeChoices: an hour, a day, a week or a month.
var FadeChoices = []int32{3600, 86_400, 7 * 86_400, 30 * 86_400}

type SetFade struct {
	Seconds *int32 `json:"seconds"`
}

type Reaction struct {
	Emoji string   `json:"emoji"`
	Users []string `json:"users"`
}

type ReactRequest struct {
	Emoji string `json:"emoji"`
}

type Attachment struct {
	ID       int64  `json:"id"`
	Name     string `json:"name"`
	Mime     string `json:"mime"`
	Size     int64  `json:"size"`
	Width    *int32 `json:"width"`
	Height   *int32 `json:"height"`
	HasThumb bool   `json:"has_thumb"`
	Voice    *Voice `json:"voice,omitempty"`
}

// Voice: a recorded voice message's length and the bars to draw for it.
type Voice struct {
	DurationMs int32 `json:"duration_ms"`
	// Loudness per bar, 0 to 255. Numbers, not bytes: a []byte would go out as base64.
	Waveform []int `json:"waveform"`
}

const (
	MaxVoiceMs      = 5 * 60 * 1000
	MaxWaveformBars = 128
)

type FileLink struct {
	URL string `json:"url"`
}

type WsTicket struct {
	Ticket string `json:"ticket"`
}

const (
	MaxAttachmentBytes       = 25 * 1024 * 1024
	MaxAttachmentsPerMessage = 10
)

type ReplyPreview struct {
	ID      int64  `json:"id"`
	From    string `json:"from"`
	Body    string `json:"body"`
	Deleted bool   `json:"deleted"`
}

const EditWindowMs = 15 * 60 * 1000

// ---------- conversations ----------

const (
	KindDirect = "direct"
	KindGroup  = "group"

	RoleOwner  = "owner"
	RoleMember = "member"
)

type Member struct {
	Username       string  `json:"username"`
	Role           string  `json:"role"`
	LastReadID     int64   `json:"last_read_id"`
	SharesReceipts bool    `json:"shares_receipts"`
	About          *string `json:"about,omitempty"`
	Avatar         *int64  `json:"avatar,omitempty"`
}

type Conversation struct {
	ID             int64          `json:"id"`
	Kind           string         `json:"kind"`
	Title          *string        `json:"title"`
	Members        []Member       `json:"members"`
	LastMessage    *Message       `json:"last_message"`
	Unread         int64          `json:"unread"`
	CreatedAt      int64          `json:"created_at"`
	FadeAfterSecs  *int32         `json:"fade_after_secs"`
	FadeSetBy      *string        `json:"fade_set_by"`
	Pinned         []ReplyPreview `json:"pinned"`
	UnreadMentions int64          `json:"unread_mentions"`
	Color          *string        `json:"color,omitempty"`
	Description    *string        `json:"description,omitempty"`
	Avatar         *int64         `json:"avatar,omitempty"`
}

type OpenDirect struct {
	Username string `json:"username"`
}

type CreateGroup struct {
	Title   string   `json:"title"`
	Members []string `json:"members"`
}

type RenameGroup struct {
	Title string `json:"title"`
}

type AddMember struct {
	Username string `json:"username"`
}

const MaxAvatarUploadBytes = 10 * 1024 * 1024

var ChatColors = []string{"coral", "teal", "moss", "ochre", "clay", "olive", "rose", "slate"}

type SetChatColor struct {
	Color *string `json:"color"`
}

const MaxGroupMembers = 100

type SendRequest struct {
	Body        string   `json:"body"`
	ReplyTo     *int64   `json:"reply_to"`
	Attachments []int64  `json:"attachments"`
	ClientKey   *string  `json:"client_key"`
	Mentions    []string `json:"mentions"`
}

type EditRequest struct {
	Body     string   `json:"body"`
	Mentions []string `json:"mentions"`
}

type ReadRequest struct {
	UpTo int64 `json:"up_to"`
}

type Presence struct {
	Online   bool   `json:"online"`
	LastSeen *int64 `json:"last_seen"`
}

type PresenceSetting struct {
	Show bool `json:"show"`
}

type Profile struct {
	Username         string  `json:"username"`
	Handle           string  `json:"handle"`
	InviteCode       string  `json:"invite_code"`
	ShowPresence     bool    `json:"show_presence"`
	IsAdmin          bool    `json:"is_admin"`
	ShowReadReceipts bool    `json:"show_read_receipts"`
	About            *string `json:"about,omitempty"`
	Avatar           *int64  `json:"avatar,omitempty"`
}

// ---------- calm ----------

type CalmSettings struct {
	QuietEnabled         bool     `json:"quiet_enabled"`
	QuietStart           string   `json:"quiet_start"`
	QuietEnd             string   `json:"quiet_end"`
	Timezone             string   `json:"timezone"`
	PausedUntil          *int64   `json:"paused_until"`
	QuietNow             bool     `json:"quiet_now"`
	BreakThrough         []string `json:"break_through"`
	DigestEnabled        bool     `json:"digest_enabled"`
	DigestTime           string   `json:"digest_time"`
	MentionsBreakThrough bool     `json:"mentions_break_through"`
}

type DigestSettings struct {
	Enabled  bool    `json:"enabled"`
	Time     string  `json:"time"`
	Timezone *string `json:"timezone"`
}

type MentionSetting struct {
	BreakThrough bool `json:"break_through"`
}

type QuietHours struct {
	Enabled  bool   `json:"enabled"`
	Start    string `json:"start"`
	End      string `json:"end"`
	Timezone string `json:"timezone"`
}

type PauseNotifications struct {
	Minutes int64 `json:"minutes"`
}

type ReceiptSetting struct {
	Show bool `json:"show"`
}

// ---------- contacts ----------

type ContactRequestBody struct {
	Handle string  `json:"handle"`
	Note   *string `json:"note"`
}

const MaxNoteChars = 200

const (
	OutcomePending  = "pending"
	OutcomeAccepted = "accepted"
)

type RequestResult struct {
	Username string `json:"username"`
	Outcome  string `json:"outcome"`
}

type ContactEntry struct {
	Username   string      `json:"username"`
	Since      int64       `json:"since"`
	Presence   *Presence   `json:"presence"`
	Note       *string     `json:"note,omitempty"`
	Boundaries *Boundaries `json:"boundaries,omitempty"`
	About      *string     `json:"about,omitempty"`
	Avatar     *int64      `json:"avatar,omitempty"`
}

// Boundaries: what you allow one contact to do. Both start allowed.
type Boundaries struct {
	Groups bool `json:"groups"`
	Status bool `json:"status"`
}

func DefaultBoundaries() Boundaries { return Boundaries{Groups: true, Status: true} }

type InviteLink struct {
	Code      string `json:"code"`
	Uses      int32  `json:"uses"`
	MaxUses   *int32 `json:"max_uses"`
	ExpiresAt *int64 `json:"expires_at"`
	CreatedAt int64  `json:"created_at"`
}

type NewInvite struct {
	MaxUses        *int32 `json:"max_uses"`
	ExpiresInHours *int64 `json:"expires_in_hours"`
}

type ContactList struct {
	Contacts []ContactEntry `json:"contacts"`
	Incoming []ContactEntry `json:"incoming"`
	Outgoing []ContactEntry `json:"outgoing"`
	Blocked  []ContactEntry `json:"blocked"`
}

// ---------- push ----------

type PushInfo struct {
	PublicKey *string `json:"public_key"`
	App       bool    `json:"app"`
}

type AppPushDevice struct {
	Token string `json:"token"`
	Key   string `json:"key"`
}

type RemoveAppPush struct {
	Token string `json:"token"`
}

type PushSubscription struct {
	Endpoint string   `json:"endpoint"`
	Keys     PushKeys `json:"keys"`
}

type PushKeys struct {
	P256dh string `json:"p256dh"`
	Auth   string `json:"auth"`
}

type RemovePush struct {
	Endpoint string `json:"endpoint"`
}

// ---------- account ----------

type ChangePassword struct {
	CurrentPassword string  `json:"current_password"`
	NewPassword     string  `json:"new_password"`
	Salt            *string `json:"salt"`
	KeyBox          *string `json:"key_box"`
}

type DeleteAccount struct {
	Password string `json:"password"`
}

type Sessions struct {
	Others int64 `json:"others"`
}

type Device struct {
	ID         string `json:"id"`
	Label      string `json:"label"`
	SignedInAt int64  `json:"signed_in_at"`
	LastSeen   int64  `json:"last_seen"`
	Current    bool   `json:"current"`
}

type LinkStart struct {
	Code      string `json:"code"`
	Secret    string `json:"secret"`
	ExpiresIn uint64 `json:"expires_in"`
}

type LinkPoll struct {
	Code   string `json:"code"`
	Secret string `json:"secret"`
}

type LinkRequest struct {
	Device    string  `json:"device"`
	PublicKey *string `json:"public_key"`
}

type LinkBegin struct {
	PublicKey *string `json:"public_key"`
}

type LinkApprove struct {
	KeyBox *string `json:"key_box"`
}

// ---------- reports ----------

var ReportReasons = []string{"spam", "harassment", "inappropriate", "impersonation", "other"}

type ReportRequest struct {
	MessageID *int64  `json:"message_id"`
	Username  *string `json:"username"`
	Reason    string  `json:"reason"`
	Note      string  `json:"note"`
	Quoted    *string `json:"quoted"`
	Block     bool    `json:"block"`
}

type ReportView struct {
	ID                int64    `json:"id"`
	Reporter          string   `json:"reporter"`
	Reported          string   `json:"reported"`
	ReportedSuspended bool     `json:"reported_suspended"`
	Reason            string   `json:"reason"`
	Note              string   `json:"note"`
	MessageID         *int64   `json:"message_id"`
	MessageBody       *string  `json:"message_body"`
	MessageFiles      []string `json:"message_files"`
	MessageSentAt     *int64   `json:"message_sent_at"`
	MessageGone       bool     `json:"message_gone"`
	Status            string   `json:"status"`
	Resolution        *string  `json:"resolution"`
	ResolvedBy        *string  `json:"resolved_by"`
	CreatedAt         int64    `json:"created_at"`
}

const (
	ActionDismiss       = "dismiss"
	ActionDeleteMessage = "delete_message"
	ActionSuspend       = "suspend"
)

type ResolveReport struct {
	Action string `json:"action"`
}

type InvitePreview struct {
	Username string `json:"username"`
}

// ---------- calls ----------

type CallParticipant struct {
	Username string `json:"username"`
	Device   string `json:"device"`
}

const MaxGroupCall = 4

// Why a call ended.
const (
	EndHungUp            = "hung_up"
	EndDeclined          = "declined"
	EndMissed            = "missed"
	EndBusy              = "busy"
	EndAnsweredElsewhere = "answered_elsewhere"
	EndConnectionLost    = "connection_lost"
)

// IceServer: field names match the browser's RTCIceServer.
type IceServer struct {
	URLs       []string `json:"urls"`
	Username   *string  `json:"username,omitempty"`
	Credential *string  `json:"credential,omitempty"`
}

type IceServers struct {
	IceServers []IceServer `json:"ice_servers"`
}

// ---------- the live connection ----------

// ClientEvent is what a device sends on the live connection; Type picks
// which of the other fields matter.
type ClientEvent struct {
	Type           string   `json:"type"`
	ConversationID int64    `json:"conversation_id"`
	Body           string   `json:"body"`
	ReplyTo        *int64   `json:"reply_to"`
	Attachments    []int64  `json:"attachments"`
	ClientKey      *string  `json:"client_key"`
	Mentions       []string `json:"mentions"`
	CallID         string   `json:"call_id"`
	Sdp            string   `json:"sdp"`
	Video          bool     `json:"video"`
	Candidate      string   `json:"candidate"`
	Device         string   `json:"device"`
	To             string   `json:"to"`
	ToDevice       string   `json:"to_device"`
	Signal         string   `json:"signal"`
}

// ClientEvent types and the fields each must carry, as the Rust server
// required them (a missing required field made the event invalid).
var clientRequired = map[string][]string{
	"send":              {"conversation_id"},
	"typing":            {"conversation_id"},
	"call_start":        {"call_id", "conversation_id", "sdp"},
	"call_answer":       {"call_id", "sdp"},
	"call_ice":          {"call_id", "candidate"},
	"call_end":          {"call_id"},
	"call_ringing_ack":  {"call_id"},
	"group_call_join":   {"conversation_id", "device"},
	"group_call_leave":  {"conversation_id", "device"},
	"group_call_signal": {"conversation_id", "device", "to", "to_device", "signal"},
}

// ParseClientEvent reads one event; an unknown type or a missing required
// field is an error.
func ParseClientEvent(data []byte) (ClientEvent, error) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return ClientEvent{}, err
	}
	var ev ClientEvent
	if err := json.Unmarshal(data, &ev); err != nil {
		return ClientEvent{}, err
	}
	required, known := clientRequired[ev.Type]
	if !known {
		return ClientEvent{}, &EventError{"unknown event type " + strconv.Quote(ev.Type)}
	}
	for _, field := range required {
		if v, ok := raw[field]; !ok || string(v) == "null" {
			return ClientEvent{}, &EventError{"missing field `" + field + "`"}
		}
	}
	return ev, nil
}

type EventError struct{ msg string }

func (e *EventError) Error() string { return e.msg }

// ServerEvent is one event for a device: {"type": ..., plus its fields}.
type ServerEvent struct {
	Type string
	// The event's fields: a struct or map whose JSON object is merged with
	// the type. Nil for events without fields.
	Data any
}

func (e ServerEvent) MarshalJSON() ([]byte, error) {
	head := `{"type":` + strconv.Quote(e.Type)
	if e.Data == nil {
		return []byte(head + "}"), nil
	}
	body, err := MarshalLists(e.Data)
	if err != nil {
		return nil, err
	}
	inner := strings.TrimSpace(string(body))
	inner = strings.TrimPrefix(inner, "{")
	if inner == "}" {
		return []byte(head + "}"), nil
	}
	return []byte(head + "," + inner), nil
}

// Events. Each returns the event ready to send.

func EvReady(username string) ServerEvent {
	return ServerEvent{"ready", map[string]any{"username": username}}
}
func EvMessage(m Message) ServerEvent        { return ServerEvent{"message", m} }
func EvMessageUpdated(m Message) ServerEvent { return ServerEvent{"message_updated", m} }
func EvError(message string) ServerEvent {
	return ServerEvent{"error", map[string]any{"message": message}}
}
func EvContactRequest(from string, note *string) ServerEvent {
	return ServerEvent{"contact_request", map[string]any{"from": from, "note": note}}
}
func EvContactAccepted(username string) ServerEvent {
	return ServerEvent{"contact_accepted", map[string]any{"username": username}}
}
func EvContactsChanged() ServerEvent { return ServerEvent{"contacts_changed", nil} }
func EvTyping(conversationID int64, from string) ServerEvent {
	return ServerEvent{"typing", map[string]any{"conversation_id": conversationID, "from": from}}
}
func EvRead(conversationID int64, reader string, lastReadID int64) ServerEvent {
	return ServerEvent{"read", map[string]any{
		"conversation_id": conversationID, "reader": reader, "last_read_id": lastReadID,
	}}
}
func EvConversationChanged(id int64) ServerEvent {
	return ServerEvent{"conversation_changed", map[string]any{"id": id}}
}
func EvConversationRemoved(id int64) ServerEvent {
	return ServerEvent{"conversation_removed", map[string]any{"id": id}}
}
func EvSignedOut() ServerEvent { return ServerEvent{"signed_out", nil} }
func EvPresence(username string, presence *Presence) ServerEvent {
	return ServerEvent{"presence", map[string]any{"username": username, "presence": presence}}
}
func EvMessagesFaded(conversationID int64, ids []int64) ServerEvent {
	if ids == nil {
		ids = []int64{}
	}
	return ServerEvent{"messages_faded", map[string]any{"conversation_id": conversationID, "ids": ids}}
}
func EvCallIncoming(callID string, conversationID int64, from, sdp string, video bool) ServerEvent {
	return ServerEvent{"call_incoming", map[string]any{
		"call_id": callID, "conversation_id": conversationID, "from": from, "sdp": sdp, "video": video,
	}}
}
func EvCallRinging(callID string) ServerEvent {
	return ServerEvent{"call_ringing", map[string]any{"call_id": callID}}
}
func EvCallAccepted(callID, sdp string) ServerEvent {
	return ServerEvent{"call_accepted", map[string]any{"call_id": callID, "sdp": sdp}}
}
func EvCallIce(callID, candidate string) ServerEvent {
	return ServerEvent{"call_ice", map[string]any{"call_id": callID, "candidate": candidate}}
}
func EvCallEnded(callID, reason string) ServerEvent {
	return ServerEvent{"call_ended", map[string]any{"call_id": callID, "reason": reason}}
}
func EvGroupCall(conversationID int64, participants []CallParticipant, startedAt int64) ServerEvent {
	if participants == nil {
		participants = []CallParticipant{}
	}
	return ServerEvent{"group_call", map[string]any{
		"conversation_id": conversationID, "participants": participants, "started_at": startedAt,
	}}
}
func EvGroupCallSignal(conversationID int64, from, fromDevice, toDevice, signal string) ServerEvent {
	return ServerEvent{"group_call_signal", map[string]any{
		"conversation_id": conversationID, "from": from, "from_device": fromDevice,
		"to_device": toDevice, "signal": signal,
	}}
}
func EvScheduledChanged(conversationID int64) ServerEvent {
	return ServerEvent{"scheduled_changed", map[string]any{"conversation_id": conversationID}}
}

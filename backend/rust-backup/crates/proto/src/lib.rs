use serde::{Deserialize, Serialize};

pub const MAX_BODY_CHARS: usize = 4000;

/// Sealed (end-to-end encrypted) text starts with this, then
/// `<conversation id>:<key epoch>:<nonce>:<ciphertext>` (base64url).
pub const SEALED_PREFIX: &str = "kx1:";
/// Sealed text is longer than the words in it (and carries file keys).
pub const MAX_SEALED_CHARS: usize = 64_000;

/// Where sealed text belongs: (conversation id, key epoch), if it is sealed.
pub fn sealed_target(text: &str) -> Option<(i64, i32)> {
    let mut parts = text.strip_prefix(SEALED_PREFIX)?.splitn(4, ':');
    let conversation = parts.next()?.parse().ok()?;
    let epoch = parts.next()?.parse().ok()?;
    let (nonce, data) = (parts.next()?, parts.next()?);
    let b64 = |s: &str| {
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    };
    (b64(nonce) && b64(data)).then_some((conversation, epoch))
}

/// An account's keys, as the device made them: the private key only ever
/// arrives locked (`key_box`), with the password and with each recovery code.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountKeys {
    /// Salt for deriving keys from the password on the device (base64url).
    pub salt: String,
    pub public_key: String,
    pub key_box: String,
    #[serde(default)]
    pub recovery: Vec<RecoveryKey>,
}

/// One recovery code as the server knows it: a verifier derived from the
/// code (never the code itself) and the private key locked with the code.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecoveryKey {
    pub verifier: String,
    pub key_box: String,
}

/// Before signing in: how this account's password is turned into keys.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Prelogin {
    /// "legacy" (the password is sent as typed) or "v1".
    pub kdf: String,
    pub salt: String,
}

/// An older account getting its keys: proves the old password, sets the new
/// derived secret and the keys.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeySetup {
    pub password: String,
    pub new_password: String,
    pub keys: AccountKeys,
}

/// My locked private key, for a device that has a session but not the key.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MyKey {
    pub kdf: String,
    pub salt: Option<String>,
    pub public_key: Option<String>,
    pub key_box: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublicKey {
    pub username: String,
    pub public_key: Option<String>,
}

/// A chat's keys as I can open them: one locked copy per epoch I was in.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationKeys {
    /// The epoch new messages must use; None: a new one must be made.
    pub current: Option<i32>,
    /// The newest epoch made so far (0: none); a new one is newest + 1.
    pub newest: i32,
    pub keys: Vec<EpochKey>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EpochKey {
    pub epoch: i32,
    pub wrapped: String,
}

/// A new key epoch for a chat: the key locked for every current member.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NewConversationKey {
    pub epoch: i32,
    pub keys: Vec<MemberKey>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemberKey {
    pub username: String,
    pub wrapped: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecoverKeyRequest {
    pub username: String,
    /// The verifier derived from the code.
    pub code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecoverKey {
    pub key_box: String,
    pub salt: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Credentials {
    pub username: String,
    pub password: String,
    /// New accounts: the keys made on the device (`password` is then the
    /// secret derived from the password, not the password).
    #[serde(default)]
    pub keys: Option<AccountKeys>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthResponse {
    pub token: String,
    pub username: String,
    /// Only when an account is created: its recovery codes, shown once.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recovery_codes: Vec<String>,
    /// The private key, locked: with the password (sign-in and recovery) or
    /// for the new device (signing in with the phone).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_box: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub salt: Option<String>,
    /// An older account without keys yet: the device sets them up now.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub needs_keys: bool,
}

/// Back into an account with a recovery code and a new password.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Recover {
    pub username: String,
    pub code: String,
    pub new_password: String,
    /// Accounts with keys: the private key locked with the new password.
    #[serde(default)]
    pub salt: Option<String>,
    #[serde(default)]
    pub key_box: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecoveryStatus {
    /// Unused codes left.
    pub left: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NewRecoveryCodes {
    pub password: String,
    /// Accounts with keys make their codes on the device.
    #[serde(default)]
    pub codes: Vec<RecoveryKey>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecoveryCodes {
    pub codes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrorBody {
    pub error: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Message {
    pub id: i64,
    pub conversation_id: i64,
    pub from: String,
    /// Empty when the message was deleted.
    pub body: String,
    pub sent_at: i64,
    /// The message this one answers, if any.
    #[serde(default)]
    pub reply_to: Option<ReplyPreview>,
    /// Unix milliseconds of the last edit.
    #[serde(default)]
    pub edited_at: Option<i64>,
    #[serde(default)]
    pub deleted: bool,
    /// Files and images sent with the message (removed when it is deleted).
    #[serde(default)]
    pub attachments: Vec<Attachment>,
    /// Grouped by emoji, in the order they were first used.
    #[serde(default)]
    pub reactions: Vec<Reaction>,
    /// Unix milliseconds when it fades, unless kept. None: it never fades.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fade_at: Option<i64>,
    /// On the chat's Kept shelf; it never fades.
    #[serde(default)]
    pub kept: bool,
    /// Who kept it (None if that account was deleted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kept_by: Option<String>,
    /// Pinned to the top of the chat.
    #[serde(default)]
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_by: Option<String>,
    /// A poll or shared list carried by this message; `body` is its question or name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub poll: Option<Poll>,
    /// A place: sent once, or shared live.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<Location>,
    /// The sending device's key for this message, on the copy sent back when
    /// it is first stored (so the device knows which of its waiting messages
    /// went out).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_key: Option<String>,
}

/// Most messages pinned in one chat at a time.
pub const MAX_PINS: usize = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PollKind {
    /// People vote for options.
    Poll,
    /// Anyone adds items and ticks them off.
    List,
}

/// A place carried by a message. Where it is travels sealed in the message
/// body; the server knows only whether it is live, and since when.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Location {
    /// Live sharing: Unix milliseconds when it stops. None: sent once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_until: Option<i64>,
    /// Unix milliseconds of the latest position.
    pub updated_at: i64,
}

/// Send a place to a chat (sealed in `body`); with `live_minutes` (15, 60
/// or 480) it keeps moving.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShareLocation {
    pub body: String,
    #[serde(default)]
    pub live_minutes: Option<u32>,
}

/// A new position for a live location, sealed.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MoveLocation {
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Poll {
    pub id: i64,
    pub kind: PollKind,
    /// Polls: more than one option may be picked.
    pub multiple: bool,
    /// Polls: voting has ended.
    pub closed: bool,
    pub items: Vec<PollItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PollItem {
    pub id: i64,
    pub text: String,
    #[serde(default)]
    pub added_by: Option<String>,
    /// Polls: who picked it.
    #[serde(default)]
    pub votes: Vec<String>,
    /// Lists: who ticked it off.
    #[serde(default)]
    pub done_by: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NewPoll {
    pub kind: PollKind,
    /// The question, or the list's name.
    pub question: String,
    /// Poll options, or a list's first items.
    #[serde(default)]
    pub items: Vec<String>,
    #[serde(default)]
    pub multiple: bool,
}

/// Your votes: replaces the ones you gave before; empty takes them back.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Vote {
    pub items: Vec<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NewItem {
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetDone {
    pub done: bool,
}

pub const MAX_QUESTION_CHARS: usize = 300;
pub const MAX_ITEM_CHARS: usize = 200;
pub const MAX_POLL_OPTIONS: usize = 12;
pub const MAX_LIST_ITEMS: usize = 100;

/// A message waiting to be sent at `send_at`. Only its writer sees it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScheduledMessage {
    pub id: i64,
    pub conversation_id: i64,
    pub body: String,
    #[serde(default)]
    pub reply_to: Option<ReplyPreview>,
    /// Unix milliseconds.
    pub send_at: i64,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScheduleRequest {
    pub body: String,
    #[serde(default)]
    pub reply_to: Option<i64>,
    /// Unix milliseconds, at least a minute ahead and at most a year.
    pub send_at: i64,
}

/// Most messages one person can have waiting.
pub const MAX_SCHEDULED: i64 = 50;

/// How long new messages can last in a chat set to fade: an hour, a day, a
/// week or a month.
pub const FADE_CHOICES: [i32; 4] = [3600, 86_400, 7 * 86_400, 30 * 86_400];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetFade {
    /// One of `FADE_CHOICES`, or None so new messages stay.
    pub seconds: Option<i32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reaction {
    pub emoji: String,
    /// Who reacted with it.
    pub users: Vec<String>,
}

/// React to a message. Sending the emoji you already used removes it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReactRequest {
    pub emoji: String,
}

/// A stored file. Download it from `/api/attachments/{id}` (and
/// `/api/attachments/{id}/thumb` when `has_thumb`), authenticated.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Attachment {
    pub id: i64,
    pub name: String,
    pub mime: String,
    pub size: i64,
    /// Images only.
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub has_thumb: bool,
    /// Set for voice messages.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice: Option<Voice>,
}

/// A recorded voice message's length and the bars to draw for it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Voice {
    pub duration_ms: i32,
    /// Loudness per bar, 0 to 255, at most `MAX_WAVEFORM_BARS`.
    pub waveform: Vec<u8>,
}

/// Longest voice message: five minutes.
pub const MAX_VOICE_MS: i32 = 5 * 60 * 1000;
pub const MAX_WAVEFORM_BARS: usize = 128;

/// A short-lived link the browser can load directly (see `/api/attachments/{id}/link`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileLink {
    pub url: String,
}

/// Single-use ticket for opening the live connection: `/ws?ticket=...`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WsTicket {
    pub ticket: String,
}

/// Largest file you can upload.
pub const MAX_ATTACHMENT_BYTES: usize = 25 * 1024 * 1024;
/// Most files one message can carry.
pub const MAX_ATTACHMENTS_PER_MESSAGE: usize = 10;

/// Enough of the quoted message to draw a reply without fetching it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplyPreview {
    pub id: i64,
    pub from: String,
    /// Shortened; empty when the quoted message was deleted.
    pub body: String,
    pub deleted: bool,
}

/// How long after sending a message can still be edited.
pub const EDIT_WINDOW_MS: i64 = 15 * 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConversationKind {
    Direct,
    Group,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    /// Created the group (or inherited it); can rename it and add or remove people.
    Owner,
    Member,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Member {
    pub username: String,
    pub role: Role,
    /// Newest message this member has read; drives read receipts. Always 0
    /// for others when receipts are not shared both ways.
    pub last_read_id: i64,
    /// Whether this member's read position is shown to you (both of you
    /// share read receipts).
    #[serde(default)]
    pub shares_receipts: bool,
    /// A short line about this person (shown with their picture).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub about: Option<String>,
    /// Version of the profile picture (Unix ms); None means there is none.
    /// Fetch it from `/api/avatars/users/{username}?v={avatar}`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Conversation {
    pub id: i64,
    pub kind: ConversationKind,
    /// Group name. None for direct chats: show the other member's name.
    pub title: Option<String>,
    /// Everyone in it, you included.
    pub members: Vec<Member>,
    pub last_message: Option<Message>,
    /// Messages from others you have not read yet.
    pub unread: i64,
    /// Unix milliseconds; orders conversations that have no messages yet.
    pub created_at: i64,
    /// New messages fade after this many seconds; None means they stay.
    #[serde(default)]
    pub fade_after_secs: Option<i32>,
    /// Who chose the current fade setting.
    #[serde(default)]
    pub fade_set_by: Option<String>,
    /// Pinned messages, newest pin first.
    #[serde(default)]
    pub pinned: Vec<ReplyPreview>,
    /// Unread messages that mention you.
    #[serde(default)]
    pub unread_mentions: i64,
    /// Your colour for this chat (one of `CHAT_COLORS`); None: chosen from its name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// Groups: what the group is about (set by the owner).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Groups: version of the group picture (Unix ms), from
    /// `/api/avatars/groups/{id}?v={avatar}`; None means there is none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpenDirect {
    pub username: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateGroup {
    pub title: String,
    /// Usernames of your contacts to add.
    pub members: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RenameGroup {
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AddMember {
    pub username: String,
}

/// Largest picture you can upload for a profile or group; it is made small on the server.
pub const MAX_AVATAR_UPLOAD_BYTES: usize = 10 * 1024 * 1024;

/// The colours a chat can take (see the web app's chat palette).
pub const CHAT_COLORS: [&str; 8] = [
    "coral", "teal", "moss", "ochre", "clay", "olive", "rose", "slate",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetChatColor {
    /// One of `CHAT_COLORS`, or None for the automatic colour.
    pub color: Option<String>,
}

/// Most people a group can hold.
pub const MAX_GROUP_MEMBERS: usize = 100;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SendRequest {
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub reply_to: Option<i64>,
    /// Ids of files you uploaded to this conversation and have not sent yet.
    #[serde(default)]
    pub attachments: Vec<i64>,
    /// Makes sending again safe: a second send with the same key is not stored twice.
    #[serde(default)]
    pub client_key: Option<String>,
    /// Who a sealed group message mentions (the server cannot read it).
    #[serde(default)]
    pub mentions: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EditRequest {
    pub body: String,
    #[serde(default)]
    pub mentions: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadRequest {
    /// Everything in the conversation up to and including this message id is read.
    pub up_to: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Presence {
    pub online: bool,
    /// Unix milliseconds when they were last connected; None if never or online.
    pub last_seen: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PresenceSetting {
    pub show: bool,
}

/// The signed-in user's own details.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Profile {
    pub username: String,
    /// "username.NNNN", the only way others can find this user.
    pub handle: String,
    /// Secret part of the user's invite link.
    pub invite_code: String,
    /// Whether contacts can see when you are online.
    #[serde(default)]
    pub show_presence: bool,
    /// Can review reports (set with ADMIN_USERS on the server).
    #[serde(default)]
    pub is_admin: bool,
    /// Whether others can see when you read their messages (reciprocal).
    #[serde(default)]
    pub show_read_receipts: bool,
    /// A short line about this person (shown with their picture).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub about: Option<String>,
    /// Version of the profile picture (Unix ms); None means there is none.
    /// Fetch it from `/api/avatars/users/{username}?v={avatar}`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<i64>,
}

/// Calm mode: when notifications stay quiet, and who may still break through.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CalmSettings {
    pub quiet_enabled: bool,
    /// Local time, "HH:MM".
    pub quiet_start: String,
    pub quiet_end: String,
    /// IANA name, such as "Asia/Beirut".
    pub timezone: String,
    /// Notifications paused until this Unix-millisecond moment.
    pub paused_until: Option<i64>,
    /// Quiet right now (quiet hours or a pause).
    pub quiet_now: bool,
    /// Contacts who still notify you while it is quiet.
    pub break_through: Vec<String>,
    /// One notification a day, at `digest_time` ("HH:MM", local), instead of one per message.
    #[serde(default)]
    pub digest_enabled: bool,
    #[serde(default)]
    pub digest_time: String,
    /// Being mentioned in a group notifies you even while it is quiet.
    #[serde(default)]
    pub mentions_break_through: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DigestSettings {
    pub enabled: bool,
    /// Local time, "HH:MM".
    pub time: String,
    /// IANA name; also becomes the time zone for quiet hours.
    #[serde(default)]
    pub timezone: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MentionSetting {
    pub break_through: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuietHours {
    pub enabled: bool,
    pub start: String,
    pub end: String,
    pub timezone: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PauseNotifications {
    /// How long to pause; 0 resumes notifications now.
    pub minutes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReceiptSetting {
    pub show: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContactRequestBody {
    pub handle: String,
    /// A short hello, so they know who is asking.
    #[serde(default)]
    pub note: Option<String>,
}

/// Longest note that can go with a contact request.
pub const MAX_NOTE_CHARS: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RequestOutcome {
    /// Waiting for the other person to accept.
    Pending,
    /// You are now contacts (they had already asked you, or it was an invite link).
    Accepted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RequestResult {
    pub username: String,
    pub outcome: RequestOutcome,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContactEntry {
    pub username: String,
    /// Unix milliseconds of the last change (request sent, accepted, blocked).
    pub since: i64,
    /// Only for accepted contacts, and only when both of you share presence.
    #[serde(default)]
    pub presence: Option<Presence>,
    /// The note sent with a request that is still waiting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// For accepted contacts: what you allow this person to do.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub boundaries: Option<Boundaries>,
    /// A short line about this person (shown with their picture).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub about: Option<String>,
    /// Version of the profile picture (Unix ms); None means there is none.
    /// Fetch it from `/api/avatars/users/{username}?v={avatar}`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<i64>,
}

/// What you allow one contact to do. Both start allowed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Boundaries {
    /// They may add you to groups.
    pub groups: bool,
    /// They may see when you are online (mutual, like the global setting).
    pub status: bool,
}

impl Default for Boundaries {
    fn default() -> Self {
        Self {
            groups: true,
            status: true,
        }
    }
}

/// An extra invite link: for a few people, for a while, or both.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InviteLink {
    pub code: String,
    /// How many people joined through it.
    pub uses: i32,
    /// None means any number of people.
    pub max_uses: Option<i32>,
    /// Unix milliseconds; None means it never expires.
    pub expires_at: Option<i64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NewInvite {
    /// 1 for a link that works for one person; None for any number.
    #[serde(default)]
    pub max_uses: Option<i32>,
    /// None for a link that never expires.
    #[serde(default)]
    pub expires_in_hours: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ContactList {
    pub contacts: Vec<ContactEntry>,
    /// Requests others sent you.
    pub incoming: Vec<ContactEntry>,
    /// Requests you sent that are still waiting.
    pub outgoing: Vec<ContactEntry>,
    pub blocked: Vec<ContactEntry>,
}

/// The server's public key for Web Push; None when push is not set up.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushInfo {
    pub public_key: Option<String>,
    /// The Android app can get notifications (Firebase is set up).
    #[serde(default)]
    pub app: bool,
}

/// The Android app turning notifications on: its Firebase token and the
/// random key (32 bytes, base64url) its notifications are encrypted with.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppPushDevice {
    pub token: String,
    pub key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoveAppPush {
    pub token: String,
}

/// What a browser's `PushSubscription.toJSON()` gives (minus fields we ignore).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushSubscription {
    pub endpoint: String,
    pub keys: PushKeys,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushKeys {
    pub p256dh: String,
    pub auth: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemovePush {
    pub endpoint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChangePassword {
    pub current_password: String,
    pub new_password: String,
    /// Accounts with keys: the private key locked with the new password.
    #[serde(default)]
    pub salt: Option<String>,
    #[serde(default)]
    pub key_box: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeleteAccount {
    pub password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Sessions {
    /// Signed-in devices other than this one.
    pub others: i64,
}

/// One signed-in device, as listed in Profile.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Device {
    /// Short id for signing this device out.
    pub id: String,
    /// Such as "Chrome on Windows" or "Kept app on Android".
    pub label: String,
    /// Unix milliseconds.
    pub signed_in_at: i64,
    pub last_seen: i64,
    /// The device asking.
    pub current: bool,
}

/// A computer asking to be signed in by a phone: shown as a QR code and as a
/// code to type. `secret` stays on the computer; it collects the session.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LinkStart {
    /// Derived from the computer's one-time public key, so the phone can tell
    /// it is giving its key to that computer.
    pub code: String,
    pub secret: String,
    /// Seconds until the code stops working.
    pub expires_in: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LinkPoll {
    pub code: String,
    pub secret: String,
}

/// What the phone sees before approving: which browser is asking.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LinkRequest {
    pub device: String,
    /// The computer's one-time public key, to lock the private key for it.
    #[serde(default)]
    pub public_key: Option<String>,
}

/// The computer asks for a code, with its one-time public key.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LinkBegin {
    #[serde(default)]
    pub public_key: Option<String>,
}

/// The phone says yes, with its private key locked for that computer.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LinkApprove {
    #[serde(default)]
    pub key_box: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReportReason {
    Spam,
    Harassment,
    Inappropriate,
    Impersonation,
    Other,
}

impl ReportReason {
    pub fn as_str(self) -> &'static str {
        match self {
            ReportReason::Spam => "spam",
            ReportReason::Harassment => "harassment",
            ReportReason::Inappropriate => "inappropriate",
            ReportReason::Impersonation => "impersonation",
            ReportReason::Other => "other",
        }
    }
}

/// Report a message (`message_id`) or a person (`username`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReportRequest {
    #[serde(default)]
    pub message_id: Option<i64>,
    #[serde(default)]
    pub username: Option<String>,
    pub reason: ReportReason,
    #[serde(default)]
    pub note: String,
    /// The reported message's text, as the reporter's device opened it
    /// (messages are sealed; moderators cannot open them).
    #[serde(default)]
    pub quoted: Option<String>,
    /// Also block the reported person.
    #[serde(default)]
    pub block: bool,
}

/// A report as moderators see it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReportView {
    pub id: i64,
    pub reporter: String,
    pub reported: String,
    pub reported_suspended: bool,
    pub reason: String,
    pub note: String,
    /// Copy of the reported message, if a message was reported.
    pub message_id: Option<i64>,
    pub message_body: Option<String>,
    pub message_files: Vec<String>,
    pub message_sent_at: Option<i64>,
    /// The message has since been deleted (by its sender or a moderator).
    pub message_gone: bool,
    pub status: String,
    pub resolution: Option<String>,
    pub resolved_by: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReportAction {
    /// Nothing to do.
    Dismiss,
    /// Delete the reported message for everyone.
    DeleteMessage,
    /// Sign the reported person out everywhere and stop them signing in.
    Suspend,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResolveReport {
    pub action: ReportAction,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InvitePreview {
    pub username: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientEvent {
    Send {
        conversation_id: i64,
        #[serde(default)]
        body: String,
        #[serde(default)]
        reply_to: Option<i64>,
        #[serde(default)]
        attachments: Vec<i64>,
        /// Makes sending again safe: a second send with the same key is not stored twice.
        #[serde(default)]
        client_key: Option<String>,
        /// Who a sealed group message mentions (the server cannot read it).
        #[serde(default)]
        mentions: Vec<String>,
    },
    /// Sent while composing; the server forwards it to the other members.
    Typing { conversation_id: i64 },
    /// Ring the other person in a direct chat. `call_id` is chosen by the
    /// caller (random, 8 to 64 letters, digits or dashes); `sdp` is the offer.
    /// `video` says the caller starts with the camera on; either side can
    /// still turn theirs on or off during any call.
    CallStart {
        call_id: String,
        conversation_id: i64,
        sdp: String,
        #[serde(default)]
        video: bool,
    },
    /// Pick up a ringing call with this answer.
    CallAnswer { call_id: String, sdp: String },
    /// A network route for the other side to try (an ICE candidate, as JSON).
    CallIce { call_id: String, candidate: String },
    /// Hang up, cancel, or decline.
    CallEnd { call_id: String },
    /// The callee's device got the call and is ringing; the caller then
    /// sees "Ringing" instead of "Calling".
    CallRingingAck { call_id: String },
    /// Join the group's call, starting it if nobody is in it. `device` is
    /// random per tab, so signals reach the right one of your devices.
    GroupCallJoin {
        conversation_id: i64,
        device: String,
    },
    GroupCallLeave {
        conversation_id: i64,
        device: String,
    },
    /// Connection setup for one other participant (offer, answer or network
    /// route, as JSON the server does not read).
    GroupCallSignal {
        conversation_id: i64,
        device: String,
        to: String,
        to_device: String,
        signal: String,
    },
}

/// One device in a group call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CallParticipant {
    pub username: String,
    pub device: String,
}

/// Most people in one group call: everyone connects to everyone.
pub const MAX_GROUP_CALL: usize = 4;

/// Why a call ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CallEndReason {
    HungUp,
    Declined,
    /// Nobody picked up in time.
    Missed,
    /// They are already in another call.
    Busy,
    /// You picked up on another device.
    AnsweredElsewhere,
    ConnectionLost,
}

/// Servers the browser may use to connect a call; the field names match the
/// browser's RTCIceServer, so the list can be handed over as is.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IceServer {
    pub urls: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IceServers {
    pub ice_servers: Vec<IceServer>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerEvent {
    Ready {
        username: String,
    },
    Message(Message),
    Error {
        message: String,
    },
    /// Someone sent you a contact request.
    ContactRequest {
        from: String,
        #[serde(default)]
        note: Option<String>,
    },
    /// You and `username` are now contacts.
    ContactAccepted {
        username: String,
    },
    /// Your contact list changed in some other way; fetch it again.
    ContactsChanged,
    /// A message was edited or deleted; replace it by id.
    MessageUpdated(Message),
    /// `from` is typing in the conversation. Lasts a few seconds unless repeated.
    Typing {
        conversation_id: i64,
        from: String,
    },
    /// `reader` has read the conversation up to `last_read_id`. Members get it
    /// as a read receipt; the reader's other devices use it to clear unread.
    Read {
        conversation_id: i64,
        reader: String,
        last_read_id: i64,
    },
    /// A conversation was created, renamed, or its members changed; fetch it again.
    ConversationChanged {
        id: i64,
    },
    /// You left or were removed from a conversation.
    ConversationRemoved {
        id: i64,
    },
    /// This device's session was ended elsewhere (password change, "sign out
    /// other devices", or account deletion). The client should sign out.
    SignedOut,
    /// A contact came online or went offline. None means they stopped sharing it.
    Presence {
        username: String,
        presence: Option<Presence>,
    },
    /// These messages faded and are gone for good; remove them.
    MessagesFaded {
        conversation_id: i64,
        ids: Vec<i64>,
    },
    /// `from` is calling you; answer with `CallAnswer` or `CallEnd`.
    CallIncoming {
        call_id: String,
        conversation_id: i64,
        from: String,
        sdp: String,
        #[serde(default)]
        video: bool,
    },
    /// Your call reached their device, which is ringing now.
    CallRinging {
        call_id: String,
    },
    /// They picked up; `sdp` is their answer.
    CallAccepted {
        call_id: String,
        sdp: String,
    },
    CallIce {
        call_id: String,
        candidate: String,
    },
    CallEnded {
        call_id: String,
        reason: CallEndReason,
    },
    /// Who is in a group's call now; empty means it ended.
    GroupCall {
        conversation_id: i64,
        participants: Vec<CallParticipant>,
        /// Unix milliseconds when the call started.
        started_at: i64,
    },
    GroupCallSignal {
        conversation_id: i64,
        from: String,
        from_device: String,
        to_device: String,
        signal: String,
    },
    /// Your messages waiting to be sent in this chat changed; fetch them again.
    ScheduledChanged {
        conversation_id: i64,
    },
}

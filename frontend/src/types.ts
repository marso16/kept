// Mirrors crates/proto/src/lib.rs. Keep the two in sync.

/** A place on the map; coordinates (millionths of a degree) come from the sealed message. */
export interface Location {
  lat_e6?: number;
  lon_e6?: number;
  accuracy_m?: number;
  /** Live sharing: when it stops (Unix ms). Absent: sent once. */
  live_until?: number;
  updated_at: number;
}

export interface Message {
  /** Sealed for keys this device does not have (end to end). */
  unreadable?: boolean;
  /** A place: sent once, or shared live. */
  location?: Location;
  /** On my own message as it is first stored: the key my device sent it with. */
  client_key?: string;
  id: number;
  conversation_id: number;
  from: string;
  /** Empty when deleted. */
  body: string;
  /** Unix milliseconds, set by the server. */
  sent_at: number;
  reply_to: ReplyPreview | null;
  edited_at: number | null;
  deleted: boolean;
  attachments: Attachment[];
  /** Grouped by emoji, in the order first used. */
  reactions: Reaction[];
  /** Unix milliseconds when it fades, unless kept. Absent: it never fades. */
  fade_at?: number | null;
  /** On the chat's Kept shelf; it never fades. */
  kept?: boolean;
  kept_by?: string | null;
  /** Pinned to the top of the chat. */
  pinned?: boolean;
  pinned_by?: string | null;
  /** A poll or shared list; `body` is its question or name. */
  poll?: Poll | null;
}

/** Matches MAX_PINS on the server. */
export const MAX_PINS = 5;

export interface Poll {
  id: number;
  kind: "poll" | "list";
  /** Polls: more than one option may be picked. */
  multiple: boolean;
  closed: boolean;
  items: PollItem[];
}

export interface PollItem {
  id: number;
  text: string;
  added_by: string | null;
  /** Polls: who picked it. */
  votes: string[];
  /** Lists: who ticked it off. */
  done_by: string | null;
}

/** Match the server's limits. */
export const MAX_QUESTION_CHARS = 300;
export const MAX_ITEM_CHARS = 200;
export const MAX_POLL_OPTIONS = 12;

/** A message waiting to be sent; only its writer sees it. */
export interface ScheduledMessage {
  id: number;
  conversation_id: number;
  body: string;
  reply_to: ReplyPreview | null;
  send_at: number;
  created_at: number;
}

export interface CallParticipant {
  username: string;
  device: string;
}

/** Matches MAX_GROUP_CALL on the server. */
export const MAX_GROUP_CALL = 4;

export type MediaKind = "photos" | "files" | "voice" | "links";

export interface Reaction {
  emoji: string;
  users: string[];
}

/** The quick reactions offered on every message. */
export const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"];

export interface Attachment {
  id: number;
  name: string;
  mime: string;
  size: number;
  /** Images only. */
  width: number | null;
  height: number | null;
  has_thumb: boolean;
  /** Set for voice messages. */
  voice?: Voice;
  /** The file's own key (from the sealed message), for opening it. */
  key?: string;
  /** A tiny preview of a picture (data: URL), from the sealed message. */
  preview?: string;
}

export interface Voice {
  duration_ms: number;
  /** Loudness per bar, 0 to 255. */
  waveform: number[];
}

/** Match the server's limits. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
export const MAX_AVATAR_UPLOAD_BYTES = 10 * 1024 * 1024;

export interface ReplyPreview {
  id: number;
  from: string;
  body: string;
  deleted: boolean;
}

/** Matches EDIT_WINDOW_MS on the server. */
export const EDIT_WINDOW_MS = 15 * 60 * 1000;

export interface Member {
  /** A short line about this person. */
  about?: string | null;
  username: string;
  role: "owner" | "member";
  /** Newest message this member has read (0 when not shared with you). */
  last_read_id: number;
  /** Both of you share read receipts, so their read position is real. */
  shares_receipts: boolean;
  /** Version of the picture (Unix ms); absent or null: no picture. */
  avatar?: number | null;
}

export interface Conversation {
  /** Groups: what the group is about. */
  description?: string | null;
  /** My colour for this chat (a palette name); absent: chosen from its name. */
  color?: string | null;
  id: number;
  kind: "direct" | "group";
  /** Group name; null for direct chats (use the other member's name). */
  title: string | null;
  /** Everyone in it, you included. */
  members: Member[];
  last_message: Message | null;
  unread: number;
  created_at: number;
  /** New messages fade after this many seconds; null means they stay. */
  fade_after_secs?: number | null;
  fade_set_by?: string | null;
  /** Pinned messages, newest pin first. */
  pinned?: ReplyPreview[];
  /** Unread messages that mention you. */
  unread_mentions?: number;
  /** Version of the picture (Unix ms); absent or null: no picture. */
  avatar?: number | null;
}

export type CallEndReason = "hung_up" | "declined" | "missed" | "busy" | "answered_elsewhere" | "connection_lost";

/** Same shape as the browser's RTCIceServer. */
export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

/** Matches FADE_CHOICES on the server. */
export const FADE_CHOICES = [
  { seconds: 3600, label: "1 hour" },
  { seconds: 86_400, label: "1 day" },
  { seconds: 7 * 86_400, label: "7 days" },
  { seconds: 30 * 86_400, label: "30 days" },
];

export function fadeLabel(seconds: number): string {
  return FADE_CHOICES.find((c) => c.seconds === seconds)?.label ?? `${Math.round(seconds / 3600)} hours`;
}

export interface Presence {
  online: boolean;
  last_seen: number | null;
}

export interface AuthResponse {
  token: string;
  username: string;
  /** Only when an account was just created: shown once. */
  recovery_codes?: string[];
  /** My private key, locked with the password (or for this new device). */
  key_box?: string;
  salt?: string;
  /** An account from before encryption: this device sets up its keys now. */
  needs_keys?: boolean;
}

/** An account's keys as made on the device; the private key only locked. */
export interface AccountKeys {
  salt: string;
  public_key: string;
  key_box: string;
  recovery: { verifier: string; key_box: string }[];
}

/** One signed-in device, as listed in Profile. */
export interface Device {
  id: string;
  label: string;
  signed_in_at: number;
  last_seen: number;
  current: boolean;
}

/** A computer's code for signing in with the phone; `secret` stays on the computer. */
export interface LinkStart {
  code: string;
  secret: string;
  expires_in: number;
}

export interface Profile {
  /** A short line about this person. */
  about?: string | null;
  username: string;
  /** "name.1234": the only way others can find you. */
  handle: string;
  invite_code: string;
  show_presence: boolean;
  /** Can review reports. */
  is_admin: boolean;
  show_read_receipts: boolean;
  /** Version of the picture (Unix ms); absent or null: no picture. */
  avatar?: number | null;
}

export interface CalmSettings {
  quiet_enabled: boolean;
  /** "HH:MM", local time. */
  quiet_start: string;
  quiet_end: string;
  timezone: string;
  paused_until: number | null;
  quiet_now: boolean;
  break_through: string[];
  /** One notification a day at `digest_time` ("HH:MM") instead of one per message. */
  digest_enabled: boolean;
  digest_time: string;
  /** Being mentioned in a group notifies you even while it is quiet. */
  mentions_break_through: boolean;
}

export type ReportReason = "spam" | "harassment" | "inappropriate" | "impersonation" | "other";

export const REPORT_REASONS: { value: ReportReason; label: string }[] = [
  { value: "spam", label: "Spam or scam" },
  { value: "harassment", label: "Harassment or threats" },
  { value: "inappropriate", label: "Inappropriate content" },
  { value: "impersonation", label: "Pretending to be someone else" },
  { value: "other", label: "Something else" },
];

export interface ReportView {
  id: number;
  reporter: string;
  reported: string;
  reported_suspended: boolean;
  reason: ReportReason;
  note: string;
  message_id: number | null;
  message_body: string | null;
  message_files: string[];
  message_sent_at: number | null;
  message_gone: boolean;
  status: "open" | "dismissed" | "actioned";
  resolution: string | null;
  resolved_by: string | null;
  created_at: number;
}

export interface ContactEntry {
  /** A short line about this person. */
  about?: string | null;
  username: string;
  since: number;
  /** Only for contacts, and only when both of you share it. */
  presence: Presence | null;
  /** The note sent with a request that is still waiting. */
  note?: string;
  /** For contacts: what you allow this person to do. */
  boundaries?: Boundaries;
  /** Version of the picture (Unix ms); absent or null: no picture. */
  avatar?: number | null;
}

/** What you allow one contact to do. Both start allowed. */
export interface Boundaries {
  /** They may add you to groups. */
  groups: boolean;
  /** They may see when you are online (works both ways). */
  status: boolean;
}

/** An extra invite link: for a few people, for a while, or both. */
export interface InviteLink {
  code: string;
  uses: number;
  max_uses: number | null;
  expires_at: number | null;
  created_at: number;
}

export const MAX_NOTE_CHARS = 200;

export interface ContactList {
  contacts: ContactEntry[];
  incoming: ContactEntry[];
  outgoing: ContactEntry[];
  blocked: ContactEntry[];
}

export interface RequestResult {
  username: string;
  outcome: "pending" | "accepted";
}

export interface InvitePreview {
  username: string;
}

export type ServerEvent =
  | { type: "ready"; username: string }
  | ({ type: "message" } & Message)
  | { type: "error"; message: string }
  | { type: "contact_request"; from: string; note?: string | null }
  | { type: "contact_accepted"; username: string }
  | { type: "contacts_changed" }
  | ({ type: "message_updated" } & Message)
  | { type: "typing"; conversation_id: number; from: string }
  | { type: "read"; conversation_id: number; reader: string; last_read_id: number }
  | { type: "conversation_changed"; id: number }
  | { type: "conversation_removed"; id: number }
  | { type: "presence"; username: string; presence: Presence | null }
  | { type: "messages_faded"; conversation_id: number; ids: number[] }
  | { type: "call_incoming"; call_id: string; conversation_id: number; from: string; sdp: string; video?: boolean }
  | { type: "call_ringing"; call_id: string }
  | { type: "call_accepted"; call_id: string; sdp: string }
  | { type: "call_ice"; call_id: string; candidate: string }
  | { type: "call_ended"; call_id: string; reason: CallEndReason }
  | {
      type: "group_call";
      conversation_id: number;
      participants: CallParticipant[];
      started_at: number;
    }
  | {
      type: "group_call_signal";
      conversation_id: number;
      from: string;
      from_device: string;
      to_device: string;
      signal: string;
    }
  | { type: "scheduled_changed"; conversation_id: number }
  | { type: "signed_out" };

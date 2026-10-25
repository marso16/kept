// Mirrors crates/proto/src/lib.rs. Keep the two in sync.

export interface Message {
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
}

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
}

export interface Voice {
  duration_ms: number;
  /** Loudness per bar, 0 to 255. */
  waveform: number[];
}

/** Match the server's limits. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;

export interface ReplyPreview {
  id: number;
  from: string;
  body: string;
  deleted: boolean;
}

/** Matches EDIT_WINDOW_MS on the server. */
export const EDIT_WINDOW_MS = 15 * 60 * 1000;

export interface Member {
  username: string;
  role: "owner" | "member";
  /** Newest message this member has read (0 when not shared with you). */
  last_read_id: number;
  /** Both of you share read receipts, so their read position is real. */
  shares_receipts: boolean;
}

export interface Conversation {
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
}

export interface Profile {
  username: string;
  /** "name.1234": the only way others can find you. */
  handle: string;
  invite_code: string;
  show_presence: boolean;
  /** Can review reports. */
  is_admin: boolean;
  show_read_receipts: boolean;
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
  username: string;
  since: number;
  /** Only for contacts, and only when both of you share it. */
  presence: Presence | null;
  /** The note sent with a request that is still waiting. */
  note?: string;
  /** For contacts: what you allow this person to do. */
  boundaries?: Boundaries;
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
  | { type: "signed_out" };

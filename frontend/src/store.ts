import { useSyncExternalStore } from "react";
import type { OutboxItem } from "./offline";
import type { CallParticipant, ContactList, Conversation, Message, Profile, ScheduledMessage } from "./types";
import { PALETTE, type PaletteName, avatarColour } from "./format";

export interface Chat {
  messages: Message[];
  loaded: boolean;
  /** No older messages left to fetch. */
  done: boolean;
  loading: boolean;
  /** Messages from this device's offline copy, not yet checked with the server. */
  stale?: boolean;
}

export type Panel = "chats" | "contacts" | "profile" | "reports";

export interface Toast {
  id: number;
  text: string;
}

export interface State {
  session: { token: string; username: string } | null;
  profile: Profile | null;
  contacts: ContactList;
  /** By conversation id. */
  convos: Record<number, Conversation>;
  chats: Record<number, Chat>;
  current: number | null;
  panel: Panel;
  online: boolean;
  toasts: Toast[];
  /** Per conversation: who is typing, with when that expires (ms). */
  typing: Record<number, Record<string, number>>;
  /** Invite code from an /add/<code> link, waiting to be shown. */
  pendingInvite: string | null;
  /** A message to scroll to and highlight once it is on screen (from search). */
  focusMessage: number | null;
  /** My messages waiting to be sent, per conversation (only chats opened so far). */
  scheduled: Record<number, ScheduledMessage[]>;
  /** Calls going on in groups, per conversation. */
  groupCalls: Record<number, GroupCallInfo>;
  /** Unsent text per conversation, kept on this device. */
  drafts: Record<number, string>;
  /** Shared from another app (Android): waiting for a chat, then for that chat's composer. */
  share: IncomingShare | null;
  /** A picture opened full screen. */
  viewing: Viewing | null;
  /** Recovery codes of a just-created account, until the person has saved them. */
  freshCodes: string[] | null;
  /** Signed in, but this device does not have the account's keys yet (password needed). */
  locked: boolean;
  /** A computer's sign-in code (from a /link/<code> link or typed), waiting for my yes. */
  linkCode: string | null;
  /** My text messages waiting to go out (offline, or not yet confirmed). */
  outbox: OutboxItem[];
}

export type Viewing = { kind: "user"; name: string } | { kind: "group"; id: number };

export interface IncomingShare {
  text: string;
  files: File[];
  /** Items that could not be taken (too large, unreadable, or too many). */
  skipped: number;
  /** The chat it goes to; null while the person is choosing. */
  conversationId: number | null;
}

export interface GroupCallInfo {
  participants: CallParticipant[];
  started_at: number;
}

export const emptyContacts: ContactList = { contacts: [], incoming: [], outgoing: [], blocked: [] };

function loadSession(): State["session"] {
  try {
    const raw = localStorage.getItem("session");
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function saveSession(session: State["session"]) {
  try {
    if (session) localStorage.setItem("session", JSON.stringify(session));
    else localStorage.removeItem("session");
  } catch {
    // Private mode or storage disabled: the session just won't survive a reload.
  }
}

export function initialState(): State {
  const invite = location.pathname.match(/^\/add\/([^/]+)\/?$/);
  const link = location.pathname.match(/^\/link\/([^/]+)\/?$/);
  return {
    session: loadSession(),
    profile: null,
    contacts: emptyContacts,
    convos: {},
    chats: {},
    current: null,
    panel: "chats",
    online: false,
    toasts: [],
    typing: {},
    focusMessage: null,
    scheduled: {},
    groupCalls: {},
    drafts: {},
    share: null,
    viewing: null,
    freshCodes: null,
    outbox: [],
    locked: false,
    linkCode: link ? decodeURIComponent(link[1]) : null,
    pendingInvite: invite ? decodeURIComponent(invite[1]) : null,
  };
}

let state: State = initialState();
const listeners = new Set<() => void>();

export function getState(): State {
  return state;
}

export function setState(update: Partial<State> | ((s: State) => Partial<State>)) {
  const patch = typeof update === "function" ? update(state) : update;
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

export function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Re-renders when the selected value changes. Select stored values, not new objects. */
export function useStore<T>(select: (s: State) => T): T {
  return useSyncExternalStore(subscribe, () => select(state));
}

/** Shared so selectors return the same object for chats not fetched yet. */
const EMPTY_CHAT: Chat = { messages: [], loaded: false, done: false, loading: false };
const NOBODY_TYPING: Record<string, number> = {};
const NOTHING_SCHEDULED: ScheduledMessage[] = [];

export const chatOf = (s: State, id: number): Chat => s.chats[id] ?? EMPTY_CHAT;
export const scheduledIn = (s: State, id: number): ScheduledMessage[] => s.scheduled[id] ?? NOTHING_SCHEDULED;
export const typingIn = (s: State, id: number): Record<string, number> => s.typing[id] ?? NOBODY_TYPING;

/** The other person in a direct chat (yourself, for an old note-to-self chat). */
export function otherMember(c: Conversation, me: string | undefined): string {
  return c.members.find((m) => m.username !== me)?.username ?? me ?? "";
}

export function convoTitle(c: Conversation, me: string | undefined): string {
  return c.kind === "group" ? (c.title ?? "Group") : otherMember(c, me);
}

/** A chat's colour: the one I picked, else the other person's (or the group name's). */
export function chatColour(c: Conversation, me: string | undefined): string {
  const picked = c.color && c.color in PALETTE ? PALETTE[c.color as PaletteName] : null;
  return picked ?? avatarColour(c.kind === "group" ? (c.title ?? String(c.id)) : otherMember(c, me));
}

/** Adds messages not already present, keeping id order. */
export function mergeMessages(existing: Message[], incoming: Message[]): Message[] {
  const seen = new Set(existing.map((m) => m.id));
  const fresh = incoming.filter((m) => !seen.has(m.id));
  if (!fresh.length) return existing;
  return [...existing, ...fresh].sort((a, b) => a.id - b.id);
}

/** Whether a group message mentions `me` by name, or everyone. */
export function mentionsMe(body: string, me: string | undefined): boolean {
  if (!me || !body.includes("@")) return false;
  const names = new RegExp(`(^|[^\\w])@(${me}|everyone)(?![\\w])`, "i");
  return names.test(body);
}

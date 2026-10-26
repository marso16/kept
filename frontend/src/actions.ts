// Everything the UI can do. Components call these; these talk to the server and the store.

import * as account from "./account";
import { forgetKeys, loadMyKeys, openAll, setKeyChangeHandler, withSealed } from "./keys";
import { endAllLive, resumeLive } from "./location";
import { App } from "@capacitor/app";
import { isNative } from "./platform";
import { ApiError, api, fetchBlob, setToken, setUnauthorizedHandler } from "./api";
import { clearFiles, sealedFiles } from "./files";
import { disablePush, registerServiceWorker } from "./push";
import { resetAppPush } from "./apppush";
import { openSocket } from "./socket";
import { clearVoice } from "./voice";
import { clearAvatars } from "./avatars";
import { connectCalls, endCalls, onCallEvent } from "./calls";
import { connectGroupCalls, endGroupCall, onGroupCallSignal, onGroupCallState, rejoinGroupCall } from "./groupcall";
import { clearDrafts, loadDrafts } from "./drafts";
import {
  type Chat,
  chatOf,
  convoTitle,
  getState,
  initialState,
  mentionsMe,
  mergeMessages,
  saveSession,
  setState,
  subscribe,
} from "./store";
import {
  type OutboxItem,
  SNAPSHOT_CHATS,
  SNAPSHOT_MESSAGES,
  type Snapshot,
  clearOffline,
  loadOutbox,
  loadSnapshot,
  newKey,
  saveOutbox,
  saveSnapshot,
} from "./offline";
import { buzz, play } from "./feedback";
import type { AuthResponse, Boundaries, Conversation, Message, Poll, ServerEvent } from "./types";

const PAGE = 50;
let socket: ReturnType<typeof openSocket> | null = null;
let toastId = 0;

/** What a failed request says when the server could not be reached at all. */
const UNREACHABLE = "Kept cannot reach the server. Check your connection.";

export const errorText = (e: unknown) =>
  // fetch rejects with a TypeError ("Failed to fetch") when there is no connection.
  e instanceof TypeError ? UNREACHABLE : e instanceof Error ? e.message : String(e);

export function toast(text: string) {
  // Offline, the chat header already says so; one toast per failed request is noise.
  if (text === UNREACHABLE && !navigator.onLine) return;
  const id = ++toastId;
  setState((s) => ({ toasts: [...s.toasts, { id, text }] }));
  setTimeout(() => setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), 4000);
}

const me = () => getState().session?.username;

function without<K extends string | number, T>(record: Record<K, T>, key: K): Record<K, T> {
  const copy = { ...record };
  delete copy[key];
  return copy;
}

// ---------- session ----------

export async function signIn(mode: "login" | "register", username: string, password: string) {
  const { res, codes } =
    mode === "login" ? await account.signIn(username, password) : await account.register(username, password);
  begin(res, codes);
}

/** A session from elsewhere (the phone approved this computer), with the key it sent. */
export function signInWith(res: AuthResponse) {
  begin(res, null);
}

/** Forgot the password: a recovery code opens the keys again, with a new password. */
export async function recoverAccount(username: string, code: string, newPassword: string) {
  const { res, codes } = await account.recover(username, code, newPassword);
  begin(res, codes);
  toast("You are back in. Every other device was signed out.");
}

/** A device signed in but without its keys (from before encryption): the password opens them. */
export async function unlockKeys(password: string) {
  const { session } = getState();
  if (!session) return;
  setToken(session.token);
  const codes = await account.unlock(session.username, password, session.token);
  setState({ locked: false, freshCodes: codes });
  start();
}

function begin(res: AuthResponse, codes: string[] | null) {
  const session = { token: res.token, username: res.username };
  saveSession(session);
  setState({ session, locked: false, freshCodes: codes?.length ? codes : null });
  start();
}

/** Connects a restored or new session: loads data and opens the live socket. */
export function start() {
  const { session } = getState();
  if (!session) return;
  setToken(session.token);
  void loadMyKeys(session.username).then((ready) => {
    if (getState().session?.username !== session.username) return;
    // Without its keys this device can read nothing: ask for the password first.
    if (!ready) setState({ locked: true });
    else connect();
  });
}

function connect() {
  const { session } = getState();
  if (!session) return;
  loadDrafts(session.username);
  void restoreOffline(session.username);
  resumeLive();
  registerServiceWorker(openFromUrl);
  listenForAppLinks();
  // A notification click may have opened us on /?c=<chat> or /?panel=contacts.
  void refreshAll().then(() => openFromUrl(location.href));
  socket?.close();
  connectCalls((event) => socket?.send(event) ?? false, toast);
  connectGroupCalls((event) => socket?.send(event) ?? false, toast);
  socket = openSocket({
    ticket: async () => (await api.wsTicket()).ticket,
    // Opened in order: each event waits for the one before it.
    onEvent: (event) => {
      events = events.then(() => openAll(event)).then(onEvent, () => onEvent(event));
    },
    onStatus: (online) => {
      setState({ online });
      if (online) void flushOutbox();
    },
    onReconnect: () => {
      void refreshAll(true);
      rejoinGroupCall();
    },
    shouldReconnect: async () => {
      try {
        await api.me();
        return true;
      } catch (e) {
        // 401 already signed us out; anything else (server down) is worth retrying.
        return !(e instanceof ApiError && e.status === 401);
      }
    },
  });
}

let events: Promise<void> = Promise.resolve();

export function signOut(callServer = true) {
  // Stop this device's notifications first, then end the session, using the
  // token captured here (it is cleared below).
  const session = getState().session?.token ?? null;
  const username = getState().session?.username;
  clearDrafts(username);
  // This device's offline copy goes too: the next person here must not see it.
  if (username) void clearOffline(username);
  clearTimeout(snapshotTimer);
  void forgetKeys();
  endAllLive();
  void (async () => {
    await disablePush(callServer ? session : null).catch(() => {});
    if (callServer && session) await api.logoutAs(session).catch(() => {});
  })();
  readSent = {};
  typingSent = {};
  endCalls();
  endGroupCall();
  resetAppPush();
  clearFiles();
  clearVoice();
  clearAvatars();
  socket?.close();
  socket = null;
  setToken(null);
  saveSession(null);
  setState({ ...initialState(), session: null, pendingInvite: null });
}

setUnauthorizedHandler(() => signOut(false));

// Someone's key changed since this device first saw it: their account was
// made again, or someone is in between. Say so; they can compare codes.
setKeyChangeHandler((names) =>
  toast(`${names.join(", ")}'s security code changed. Compare it with them: chat menu, Encryption.`),
);
// A restored session's token is needed by anything that loads on first render,
// before App's effect calls start().
setToken(getState().session?.token ?? null);

/** In the app, a kept.marcelinokeyrouz.com/link/... link opened from the camera arrives here. */
let appLinks = false;
function listenForAppLinks() {
  if (!isNative || appLinks) return;
  appLinks = true;
  void App.addListener("appUrlOpen", (e) => openFromUrl(e.url));
  void App.getLaunchUrl().then((launch) => launch?.url && openFromUrl(launch.url));
}

// ---------- offline copy and outbox ----------

/** Opens on this device's copy of the chats while the server is asked. */
async function restoreOffline(username: string) {
  const [snap, outbox] = await Promise.all([loadSnapshot(username), loadOutbox(username)]);
  if (getState().session?.username !== username) return;
  if (outbox.length) {
    setState((s) => ({ outbox: [...outbox, ...s.outbox.filter((o) => !outbox.some((x) => x.key === o.key))] }));
  }
  // The server already answered: its data is newer than the copy.
  if (snap && !Object.keys(getState().convos).length) {
    const convos: Record<number, Conversation> = {};
    for (const c of snap.convos) convos[c.id] = c;
    const chats: Record<number, Chat> = {};
    for (const [id, messages] of Object.entries(snap.messages)) {
      chats[Number(id)] = { messages, loaded: false, done: false, loading: false, stale: true };
    }
    setState((s) => ({
      profile: s.profile ?? snap.profile,
      contacts: s.contacts.contacts.length ? s.contacts : snap.contacts,
      convos,
      chats: { ...chats, ...s.chats },
    }));
  }
  if (outbox.length) void flushOutbox();
}

let snapshotTimer: ReturnType<typeof setTimeout> | undefined;
let lastSaved: { convos: unknown; chats: unknown; outbox: unknown } = { convos: null, chats: null, outbox: null };

/** Saves the copy a moment after things change (not on every keystroke of state). */
subscribe(() => {
  const s = getState();
  if (!s.session || !s.profile) return;
  if (s.outbox !== lastSaved.outbox) {
    lastSaved.outbox = s.outbox;
    void saveOutbox(s.session.username, s.outbox);
  }
  if (s.convos === lastSaved.convos && s.chats === lastSaved.chats) return;
  lastSaved = { ...lastSaved, convos: s.convos, chats: s.chats };
  clearTimeout(snapshotTimer);
  snapshotTimer = setTimeout(() => {
    const now = getState();
    if (!now.session || now.session.username !== s.session?.username) return;
    void saveSnapshot(now.session.username, snapshotOf(now));
  }, 1500);
});

function snapshotOf(s: ReturnType<typeof getState>): Snapshot {
  const convos = Object.values(s.convos);
  const recent = [...convos]
    .sort((a, b) => (b.last_message?.id ?? 0) - (a.last_message?.id ?? 0))
    .slice(0, SNAPSHOT_CHATS);
  const messages: Record<number, Message[]> = {};
  for (const c of recent) {
    const chat = s.chats[c.id];
    if (chat?.messages.length) messages[c.id] = chat.messages.slice(-SNAPSHOT_MESSAGES);
  }
  return { profile: s.profile, contacts: s.contacts, convos, messages, saved_at: Date.now() };
}

/** Last time each waiting message was sent, by key (not saved). */
const tried = new Map<string, number>();
let flushing = false;

/**
 * Sends what is waiting, oldest first, over HTTP. Safe to repeat: the key
 * stops the server storing a message twice. A refusal (not a lost
 * connection) marks the message failed instead of trying forever.
 */
async function flushOutbox() {
  if (flushing) return;
  flushing = true;
  try {
    for (const item of getState().outbox) {
      if (item.failed || !getState().outbox.some((o) => o.key === item.key)) continue;
      tried.set(item.key, Date.now());
      try {
        const sent = await withSealed(item.conversation_id, async (sealWith) => {
          const files = item.files ?? [];
          const sealed = await sealWith({ t: item.body, ...(files.length ? { a: files } : {}) });
          return api.send(
            item.conversation_id,
            sealed,
            item.reply_to ?? undefined,
            item.attachments ?? [],
            item.key,
            item.mentions ?? [],
          );
        });
        receive(sent);
      } catch (e) {
        if (e instanceof ApiError && e.status !== 401) {
          markFailed(item.key, errorText(e));
          continue;
        }
        break; // Still offline: keep the rest in order for next time.
      }
    }
  } finally {
    flushing = false;
  }
}

function markFailed(key: string, why: string) {
  setState((s) => ({ outbox: s.outbox.map((o) => (o.key === key ? { ...o, failed: why } : o)) }));
}

export function retryWaiting(key: string) {
  setState((s) => ({ outbox: s.outbox.map((o) => (o.key === key ? { ...o, failed: undefined } : o)) }));
  void flushOutbox();
}

export function discardWaiting(key: string) {
  setState((s) => ({ outbox: s.outbox.filter((o) => o.key !== key) }));
}

// A message sent into a connection that silently died gets no answer; send
// it again over HTTP after a while.
setInterval(() => {
  const s = getState();
  if (!s.session || !s.outbox.length || !navigator.onLine) return;
  const due = s.outbox.some((o) => !o.failed && Date.now() - (tried.get(o.key) ?? 0) > 8000);
  if (due) void flushOutbox();
}, 4000);

/** Handles links from notifications: /?c=<conversation id> or /?panel=contacts. */
export function openFromUrl(href: string) {
  const url = new URL(href, location.origin);
  // A computer's QR code, opened in the app: ask whether to sign it in.
  const link = url.pathname.match(/^\/link\/([^/]+)\/?$/);
  if (link) {
    setState({ linkCode: decodeURIComponent(link[1]) });
    if (url.pathname === location.pathname) history.replaceState(null, "", "/");
    return;
  }
  const chat = Number(url.searchParams.get("c"));
  const panel = url.searchParams.get("panel");
  if (!chat && !panel) return;
  if (url.pathname === location.pathname) history.replaceState(null, "", location.pathname);
  if (chat) void openChat(chat);
  else if (panel === "contacts" || panel === "profile" || panel === "chats" || panel === "reports") {
    setState({ panel, current: null });
  }
}

/** Loads profile, contacts and conversations. With `resync`, also catches up the open chat. */
async function refreshAll(resync = false) {
  try {
    const [profile, contacts, list] = await Promise.all([api.me(), api.contacts(), api.conversations()]);
    const convos: Record<number, Conversation> = {};
    for (const c of list) convos[c.id] = c;
    setState({ profile, contacts, convos });
    const id = getState().current;
    if (resync && id !== null) {
      const msgs = await api.history(id, undefined, PAGE);
      updateChat(id, (c) => ({ ...c, messages: mergeMessages(c.messages, msgs) }));
      markRead(id);
    }
  } catch (e) {
    // Offline with this device's copy on screen: the status shows it; no toast.
    const offlineWithCopy = !(e instanceof ApiError) && Object.keys(getState().convos).length > 0;
    if (getState().session && !offlineWithCopy) toast(errorText(e));
  }
}

/** Fetches one conversation again; drops it if we are no longer in it. */
async function refreshConvo(id: number) {
  try {
    const convo = await api.conversation(id);
    setState((s) => ({ convos: { ...s.convos, [id]: convo } }));
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) forget(id);
  }
}

function forget(id: number) {
  setState((s) => ({
    convos: without(s.convos, id),
    chats: without(s.chats, id),
    typing: without(s.typing, id),
    current: s.current === id ? null : s.current,
  }));
}

// ---------- live events ----------

function onEvent(event: ServerEvent) {
  switch (event.type) {
    case "ready":
      // The server follows up with the group calls going on right now.
      setState({ groupCalls: {} });
      break;
    case "group_call":
      onGroupCallState(event.conversation_id, event.participants, event.started_at);
      break;
    case "group_call_signal":
      onGroupCallSignal(event);
      break;
    case "scheduled_changed":
      if (getState().scheduled[event.conversation_id]) void loadScheduled(event.conversation_id);
      break;
    case "message":
      receive(event);
      break;
    case "message_updated":
      applyUpdate(event);
      break;
    case "error":
      toast(event.message);
      break;
    case "contact_request":
      toast(event.note ? `${event.from} wants to connect: ${event.note}` : `${event.from} wants to connect with you`);
      void refreshContacts();
      break;
    case "contact_accepted":
      toast(`You and ${event.username} are now contacts`);
      void refreshContacts();
      break;
    case "contacts_changed":
      void refreshContacts();
      break;
    case "typing":
      showTyping(event.conversation_id, event.from);
      break;
    case "read":
      onRead(event.conversation_id, event.reader, event.last_read_id);
      break;
    case "conversation_changed":
      void refreshConvo(event.id);
      break;
    case "conversation_removed": {
      const convo = getState().convos[event.id];
      if (convo) {
        toast(
          convo.kind === "group"
            ? `You are no longer in ${convoTitle(convo, me())}`
            : `Your chat with ${convoTitle(convo, me())} was deleted`,
        );
      }
      forget(event.id);
      break;
    }
    case "signed_out":
      signOut(false);
      toast("You were signed out on this device from another device.");
      break;
    case "call_incoming":
    case "call_ringing":
    case "call_accepted":
    case "call_ice":
    case "call_ended":
      onCallEvent(event);
      break;
    case "messages_faded":
      removeFaded(event.conversation_id, event.ids);
      break;
    case "presence":
      setState((s) => ({
        contacts: {
          ...s.contacts,
          contacts: s.contacts.contacts.map((c) =>
            c.username === event.username ? { ...c, presence: event.presence } : c,
          ),
        },
      }));
      break;
  }
}

function receive(m: Message) {
  if (m.client_key && getState().outbox.some((o) => o.key === m.client_key)) {
    setState((s) => ({ outbox: s.outbox.filter((o) => o.key !== m.client_key) }));
  }
  const s = getState();
  const id = m.conversation_id;
  const convo = s.convos[id];
  const chat = chatOf(s, id);
  const messages = mergeMessages(chat.messages, [m]);
  if (messages === chat.messages) return; // already have it
  const incoming = m.from !== me();
  const viewing = s.current === id && !document.hidden;
  const mention = incoming && !viewing && convo?.kind === "group" && mentionsMe(m.body, me());
  setState({
    chats: { ...s.chats, [id]: { ...chat, messages } },
    convos: convo
      ? {
          ...s.convos,
          [id]: {
            ...convo,
            last_message: !convo.last_message || m.id >= convo.last_message.id ? m : convo.last_message,
            unread: convo.unread + (incoming && !viewing ? 1 : 0),
            unread_mentions: (convo.unread_mentions ?? 0) + (mention ? 1 : 0),
          },
        }
      : s.convos,
    // A message from someone ends their typing indicator.
    typing: incoming && s.typing[id] ? { ...s.typing, [id]: without(s.typing[id], m.from) } : s.typing,
  });
  // A message in a conversation we have not seen yet (a new group or chat).
  if (!convo) void refreshConvo(id);
  if (incoming && viewing) {
    markRead(id);
    play("receive");
    buzz("receive");
  }
}

/** Replaces an edited or deleted message, and refreshes replies that quote it. */
function applyUpdate(m: Message) {
  const id = m.conversation_id;
  setState((s) => {
    const chat = chatOf(s, id);
    const messages = chat.messages.map((x) => {
      if (x.id === m.id) return m;
      if (x.reply_to?.id === m.id) {
        return { ...x, reply_to: { ...x.reply_to, deleted: m.deleted, body: m.deleted ? "" : m.body.slice(0, 160) } };
      }
      return x;
    });
    const convo = s.convos[id];
    return {
      chats: { ...s.chats, [id]: { ...chat, messages } },
      convos: convo?.last_message?.id === m.id ? { ...s.convos, [id]: { ...convo, last_message: m } } : s.convos,
    };
  });
}

/** Faded messages are gone for good: drop them, and blank quotes of them. */
function removeFaded(id: number, ids: number[]) {
  const gone = new Set(ids);
  setState((s) => {
    const chat = s.chats[id];
    if (!chat) return {};
    const messages = chat.messages
      .filter((m) => !gone.has(m.id))
      .map((m) => (m.reply_to && gone.has(m.reply_to.id) ? { ...m, reply_to: null } : m));
    const convo = s.convos[id];
    const pinned = convo?.pinned?.filter((p) => !gone.has(p.id));
    return {
      chats: { ...s.chats, [id]: { ...chat, messages } },
      convos: convo && pinned?.length !== convo.pinned?.length ? { ...s.convos, [id]: { ...convo, pinned } } : s.convos,
    };
  });
}

/** Pins a message to the top of the chat, or unpins it. */
export async function setPinned(m: Message, pin: boolean) {
  try {
    applyUpdate(await (pin ? api.pin(m.id) : api.unpin(m.id)));
    await refreshConvo(m.conversation_id);
  } catch (e) {
    toast(errorText(e));
  }
}

// ---------- polls and lists ----------

/** Creates a poll or list in a chat. Throws so the dialog can show the error. */
export async function createPoll(
  id: number,
  poll: { kind: Poll["kind"]; question: string; items: string[]; multiple: boolean },
) {
  // The question and every item are sealed, each on its own.
  const sent = await withSealed(id, async (sealWith) =>
    api.createPoll(id, {
      ...poll,
      question: await sealWith({ t: poll.question }),
      items: await Promise.all(poll.items.map((t) => sealWith({ t }))),
    }),
  );
  receive(sent);
}

/** Adds an item to a shared list, sealed. */
export async function addListItem(chat: number, pollId: number, text: string) {
  await pollAction(() => withSealed(chat, async (sealWith) => api.addItem(pollId, await sealWith({ t: text }))));
}

/** Runs a poll change and shows the updated message. */
export async function pollAction(change: () => Promise<Message>) {
  try {
    applyUpdate(await change());
  } catch (e) {
    toast(errorText(e));
  }
}

// ---------- send later ----------

export async function loadScheduled(id: number) {
  try {
    const list = await api.scheduled(id);
    setState((s) => ({ scheduled: { ...s.scheduled, [id]: list } }));
  } catch {
    // Not important enough to interrupt; the list stays as it was.
  }
}

/** Schedules a message. Throws so the composer keeps the text on failure. */
export async function scheduleMessage(id: number, body: string, sendAt: number, replyTo?: number) {
  const list = await withSealed(id, async (sealWith) => api.schedule(id, await sealWith({ t: body }), sendAt, replyTo));
  setState((s) => ({ scheduled: { ...s.scheduled, [id]: list } }));
}

export async function rescheduleMessage(id: number, scheduledId: number, sendAt: number) {
  try {
    const list = await api.reschedule(scheduledId, sendAt);
    setState((s) => ({ scheduled: { ...s.scheduled, [id]: list } }));
  } catch (e) {
    toast(errorText(e));
  }
}

export async function cancelScheduled(id: number, scheduledId: number) {
  setState((s) => ({
    scheduled: { ...s.scheduled, [id]: (s.scheduled[id] ?? []).filter((m) => m.id !== scheduledId) },
  }));
  try {
    await api.cancelScheduled(scheduledId);
  } catch (e) {
    toast(errorText(e));
  }
  void loadScheduled(id);
}

export async function sendScheduledNow(id: number, scheduledId: number) {
  setState((s) => ({
    scheduled: { ...s.scheduled, [id]: (s.scheduled[id] ?? []).filter((m) => m.id !== scheduledId) },
  }));
  try {
    await api.sendScheduledNow(scheduledId);
  } catch (e) {
    toast(errorText(e));
  }
  void loadScheduled(id);
}

/** Keeps a message (on the chat's shelf, never fades) or lets it fade again. */
export async function setKept(m: Message, keep: boolean) {
  try {
    applyUpdate(await (keep ? api.keep(m.id) : api.unkeep(m.id)));
  } catch (e) {
    toast(errorText(e));
  }
}

/** My colour for a chat (a palette name), or null for the automatic one. */
export async function setChatColor(id: number, color: string | null) {
  try {
    const convo = await api.setChatColor(id, color);
    setState((s) => ({ convos: { ...s.convos, [id]: convo } }));
  } catch (e) {
    toast(errorText(e));
  }
}

export async function setFade(id: number, seconds: number | null) {
  try {
    const convo = await api.setFade(id, seconds);
    setState((s) => ({ convos: { ...s.convos, [id]: convo } }));
  } catch (e) {
    toast(errorText(e));
  }
}

const TYPING_MS = 5000;

function showTyping(id: number, from: string) {
  setState((s) => ({ typing: { ...s.typing, [id]: { ...s.typing[id], [from]: Date.now() + TYPING_MS } } }));
  setTimeout(() => {
    const until = getState().typing[id]?.[from];
    if (until && until <= Date.now()) {
      setState((s) => ({ typing: { ...s.typing, [id]: without(s.typing[id] ?? {}, from) } }));
    }
  }, TYPING_MS + 50);
}

/** `reader` read conversation `id` up to `lastReadId`. */
function onRead(id: number, reader: string, lastReadId: number) {
  setState((s) => {
    const convo = s.convos[id];
    if (!convo) return {};
    const members = convo.members.map((m) =>
      m.username === reader && m.last_read_id < lastReadId ? { ...m, last_read_id: lastReadId } : m,
    );
    let unread = convo.unread;
    let mentions = convo.unread_mentions;
    if (reader === me()) {
      // Read on another of my devices (or echoed back from this one).
      const chat = s.chats[id];
      unread = chat?.loaded
        ? chat.messages.filter((m) => m.from !== reader && !m.deleted && m.id > lastReadId).length
        : convo.last_message && convo.last_message.id <= lastReadId
          ? 0
          : convo.unread;
      if (!unread) mentions = 0;
    }
    return { convos: { ...s.convos, [id]: { ...convo, members, unread, unread_mentions: mentions } } };
  });
}

document.addEventListener("visibilitychange", () => {
  const id = getState().current;
  if (!document.hidden && id !== null) markRead(id);
});

// ---------- chats ----------

function updateChat(id: number, fn: (c: Chat) => Chat) {
  setState((s) => ({ chats: { ...s.chats, [id]: fn(chatOf(s, id)) } }));
}

/** Highest id already reported as read, per conversation, so the same mark is not sent twice. */
let readSent: Record<number, number> = {};

/** Clears unread here and tells the server (which syncs other devices and sends receipts). */
export function markRead(id: number) {
  const s = getState();
  const convo = s.convos[id];
  if (convo?.unread || convo?.unread_mentions) {
    setState({ convos: { ...s.convos, [id]: { ...convo, unread: 0, unread_mentions: 0 } } });
  }
  const messages = chatOf(s, id).messages;
  // The server clamps this to the newest real message.
  const upTo = Math.max(messages[messages.length - 1]?.id ?? 0, convo?.last_message?.id ?? 0);
  if (!upTo || (readSent[id] ?? 0) >= upTo) return;
  readSent[id] = upTo;
  api.markRead(id, upTo).catch(() => {
    delete readSent[id];
  });
}

export async function openChat(id: number) {
  setState({ current: id, panel: "chats" });
  if (!getState().scheduled[id]) void loadScheduled(id);
  if (chatOf(getState(), id).loaded) {
    markRead(id);
    return;
  }
  try {
    const msgs = await api.history(id, undefined, PAGE);
    updateChat(id, (c) => {
      // The offline copy may hold messages since deleted, faded or edited:
      // the server's page replaces it. Keep only what arrived live after it.
      const newest = msgs[msgs.length - 1]?.id ?? 0;
      const base = c.messages.filter((m) => m.id > newest);
      return {
        ...c,
        messages: c.stale ? mergeMessages(msgs, base) : mergeMessages(c.messages, msgs),
        loaded: true,
        stale: false,
        done: msgs.length < PAGE,
      };
    });
    if (getState().current === id) markRead(id);
  } catch (e) {
    // Offline with a copy on screen: no need to complain.
    if (e instanceof ApiError || !chatOf(getState(), id).messages.length) toast(errorText(e));
  }
}

/** Opens (creating if needed) the direct chat with a contact. */
export async function openDirect(username: string) {
  try {
    const convo = await api.openDirect(username);
    setState((s) => ({ convos: { ...s.convos, [convo.id]: convo } }));
    await openChat(convo.id);
  } catch (e) {
    toast(errorText(e));
  }
}

export function closeChat() {
  setState({ current: null });
}

/** Fetches the page before the oldest loaded message. Returns whether anything was added. */
export async function loadOlder(id: number): Promise<boolean> {
  const chat = chatOf(getState(), id);
  if (!chat.loaded || chat.done || chat.loading || !chat.messages.length) return false;
  updateChat(id, (c) => ({ ...c, loading: true }));
  try {
    const msgs = await api.history(id, chat.messages[0].id, PAGE);
    updateChat(id, (c) => ({
      ...c,
      loading: false,
      done: msgs.length < PAGE,
      messages: mergeMessages(c.messages, msgs),
    }));
    return msgs.length > 0;
  } catch (e) {
    updateChat(id, (c) => ({ ...c, loading: false }));
    toast(errorText(e));
    return false;
  }
}

/** Toggles your reaction: the same emoji again removes it. */
export async function react(messageId: number, emoji: string) {
  try {
    applyUpdate(await api.react(messageId, emoji));
  } catch (e) {
    toast(errorText(e));
  }
}

/** Opens a chat at a message (from search): loads older history until it is there. */
export async function openMessage(conversationId: number, messageId: number) {
  await openChat(conversationId);
  for (let page = 0; page < 40; page++) {
    const chat = chatOf(getState(), conversationId);
    if (chat.messages.some((m) => m.id === messageId) || chat.done) break;
    if (!(await loadOlder(conversationId))) break;
  }
  setState({ focusMessage: messageId });
}

/** Who a group message mentions: the server cannot read the text, so the device says. */
function mentionsIn(id: number, body: string): string[] {
  const convo = getState().convos[id];
  if (!convo || convo.kind !== "group" || !body.includes("@")) return [];
  return ["everyone", ...convo.members.map((m) => m.username)].filter((name) =>
    new RegExp(`(^|[^\\w])@${name}(?![\\w])`, "i").test(body),
  );
}

/**
 * Sends a message, sealed on this device. It waits in the outbox until the
 * server confirms it (shown in the chat meanwhile), so a dropped connection
 * does not lose it; files go with their keys, sealed in the message.
 */
export function sendMessage(id: number, body: string, replyTo?: number, attachments: number[] = []) {
  play("send");
  buzz("send");
  const item: OutboxItem = {
    key: newKey(),
    conversation_id: id,
    body,
    reply_to: replyTo ?? null,
    created: Date.now(),
    attachments,
    files: sealedFiles(attachments),
    mentions: mentionsIn(id, body),
  };
  setState((s) => ({ outbox: [...s.outbox, item] }));
  void flushOutbox();
}

export async function editMessage(id: number, body: string) {
  // The files stay: their keys go into the new sealed text too.
  const message = Object.values(getState().chats)
    .flatMap((c) => c.messages)
    .find((m) => m.id === id);
  if (!message) return;
  try {
    const updated = await withSealed(message.conversation_id, async (sealWith) => {
      const files = sealedFiles(message.attachments.map((a) => a.id));
      const sealed = await sealWith({ t: body, ...(files.length ? { a: files } : {}) });
      return api.edit(id, sealed, mentionsIn(message.conversation_id, body));
    });
    applyUpdate(updated);
  } catch (e) {
    toast(errorText(e));
  }
}

export async function deleteMessage(id: number) {
  try {
    applyUpdate(await api.deleteMessage(id));
  } catch (e) {
    toast(errorText(e));
  }
}

let typingSent: Record<number, number> = {};

/** Tells the other members I am typing, at most every few seconds. */
export function notifyTyping(id: number) {
  const now = Date.now();
  if (now - (typingSent[id] ?? 0) < 3000) return;
  typingSent[id] = now;
  socket?.send({ type: "typing", conversation_id: id });
}

// ---------- groups ----------

function store(convo: Conversation) {
  setState((s) => ({ convos: { ...s.convos, [convo.id]: convo } }));
}

/** Creates a group and opens it. Throws so the dialog can show the error. */
export async function createGroup(title: string, members: string[]) {
  const convo = await api.createGroup(title, members);
  store(convo);
  await openChat(convo.id);
}

export async function renameGroup(id: number, title: string) {
  try {
    store(await api.renameGroup(id, title));
  } catch (e) {
    toast(errorText(e));
  }
}

export async function addMember(id: number, username: string) {
  try {
    store(await api.addMember(id, username));
  } catch (e) {
    toast(errorText(e));
  }
}

export async function removeMember(id: number, username: string) {
  try {
    await api.removeMember(id, username);
    await refreshConvo(id);
  } catch (e) {
    toast(errorText(e));
  }
}

export async function leaveGroup(id: number) {
  const username = me();
  if (!username) return;
  try {
    await api.removeMember(id, username);
    forget(id);
  } catch (e) {
    toast(errorText(e));
  }
}

// ---------- contacts ----------

export async function refreshContacts() {
  try {
    setState({ contacts: await api.contacts() });
  } catch (e) {
    toast(errorText(e));
  }
}

/** Sends a request by handle or invite link. Returns a sentence describing the result; throws on error. */
/** A handle gets a request (with the optional note); an invite link connects right away. */
export async function addContact(input: string, note = ""): Promise<string> {
  const link = input.trim().match(/\/add\/([^/?#\s]+)/);
  const result = link ? await api.acceptInvite(link[1]) : await api.requestContact(input, note);
  await refreshContacts();
  return result.outcome === "accepted"
    ? `You and ${result.username} are now contacts.`
    : `Request sent to ${result.username}. You can chat once they accept.`;
}

export type ContactAction = "accept" | "decline" | "remove" | "block" | "unblock";

export async function contactAction(action: ContactAction, user: string) {
  try {
    await api[action](user);
    await refreshContacts();
  } catch (e) {
    toast(errorText(e));
  }
}

export async function setBoundaries(user: string, boundaries: Boundaries) {
  try {
    await api.setBoundaries(user, boundaries);
    await refreshContacts();
  } catch (e) {
    toast(errorText(e));
  }
}

export async function acceptInvite(code: string) {
  const result = await api.acceptInvite(code);
  dismissInvite();
  await refreshContacts();
  if (result.outcome === "accepted") void openDirect(result.username);
  else toast(`Request sent to ${result.username}`);
}

export function dismissInvite() {
  setState({ pendingInvite: null });
  history.replaceState(null, "", "/");
}

// ---------- account ----------

/** Changes the password; other devices get signed out. Throws so the form can show the error. */
export async function changePassword(current: string, next: string) {
  // The private key is locked again with the new password, on this device.
  await account.changePassword(current, next);
  toast("Password changed. Your other devices were signed out.");
}

export async function signOutOthers() {
  try {
    await api.signOutOthers();
    toast("Signed out of all other devices");
  } catch (e) {
    toast(errorText(e));
  }
}

/** Downloads everything you can see as a JSON file. */
export async function downloadMyData() {
  try {
    // Messages come sealed; they are opened here so the file is readable.
    const data = await openAll(JSON.parse(await (await fetchBlob("/api/me/export")).text()));
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `kept-export-${me() ?? "me"}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
  } catch (e) {
    toast(errorText(e));
  }
}

/** Deletes the account for good. Throws so the form can show a wrong password. */
export async function deleteAccount(password: string) {
  await api.deleteAccount(await account.passwordSecret(password));
  signOut(false);
  toast("Your account and everything in it was deleted.");
}

// ---------- profile ----------

export async function setAbout(text: string) {
  try {
    setState({ profile: await api.setAbout(text) });
    toast(text.trim() ? "About line saved" : "About line removed");
  } catch (e) {
    toast(errorText(e));
  }
}

export async function setDescription(id: number, text: string) {
  try {
    store(await api.setDescription(id, text));
    toast("Description saved");
  } catch (e) {
    toast(errorText(e));
  }
}

/** Sets my profile picture (a file) or removes it (null). */
export async function setMyAvatar(file: File | null) {
  try {
    const profile = file ? await api.setAvatar(file) : await api.removeAvatar();
    setState({ profile });
    toast(file ? "Profile picture updated" : "Profile picture removed");
  } catch (e) {
    toast(errorText(e));
  }
}

export async function setGroupAvatar(id: number, file: File | null) {
  try {
    store(file ? await api.setGroupAvatar(id, file) : await api.removeGroupAvatar(id));
    toast(file ? "Group picture updated" : "Group picture removed");
  } catch (e) {
    toast(errorText(e));
  }
}

export async function newHandle() {
  try {
    setState({ profile: await api.newHandle() });
    toast("Your handle has a new number. The old one no longer works.");
  } catch (e) {
    toast(errorText(e));
  }
}

export async function setPresenceVisible(show: boolean) {
  try {
    await api.setPresence(show);
    setState((s) => ({ profile: s.profile && { ...s.profile, show_presence: show } }));
    await refreshContacts();
  } catch (e) {
    toast(errorText(e));
  }
}

export async function setReceiptsVisible(show: boolean) {
  try {
    await api.setReceipts(show);
    setState((s) => ({ profile: s.profile && { ...s.profile, show_read_receipts: show } }));
  } catch (e) {
    toast(errorText(e));
  }
}

export async function newInvite() {
  try {
    setState({ profile: await api.newInvite() });
    toast("New invite link created. The old link no longer works.");
  } catch (e) {
    toast(errorText(e));
  }
}

/** Old-style copy, for plain-HTTP pages where navigator.clipboard is unavailable. */
function legacyCopy(text: string): boolean {
  const area = document.createElement("textarea");
  area.value = text;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  const ok = document.execCommand("copy");
  area.remove();
  return ok;
}

export async function copy(text: string, what: string) {
  try {
    if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(text);
    else if (!legacyCopy(text)) throw new Error("copy failed");
    toast(`${what} copied`);
  } catch {
    toast(`Could not copy. Select the ${what.toLowerCase()} and copy it manually.`);
  }
}

// ---------- search ----------

/**
 * Searches messages on this device: messages are sealed end to end, so the
 * server cannot. Covers the chats opened here and this device's offline copy.
 * Every word typed must start a word in the message.
 */
export async function searchHere(query: string, limit = 30): Promise<Message[]> {
  const terms = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  if (!terms.length) return [];
  const s = getState();
  const pool = new Map<number, Message>();
  const snap = s.session ? await loadSnapshot(s.session.username) : null;
  for (const list of Object.values(snap?.messages ?? {})) for (const m of list) pool.set(m.id, m);
  for (const chat of Object.values(s.chats)) for (const m of chat.messages) pool.set(m.id, m);
  const found: Message[] = [];
  for (const m of pool.values()) {
    if (m.deleted || !m.body || !s.convos[m.conversation_id]) continue;
    const words = m.body.toLowerCase().split(/[^\p{L}\p{N}]+/u);
    if (terms.every((t) => words.some((w) => w.startsWith(t)))) found.push(m);
  }
  return found.sort((a, b) => b.id - a.id).slice(0, limit);
}

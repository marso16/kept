import type {
  AccountKeys,
  Attachment,
  AuthResponse,
  Boundaries,
  CalmSettings,
  ContactList,
  Conversation,
  Device,
  IceServer,
  InviteLink,
  InvitePreview,
  LinkStart,
  MediaKind,
  Message,
  Poll,
  Profile,
  ReportView,
  RequestResult,
  ScheduledMessage,
  Voice,
} from "./types";
import { openAll } from "./keys";
import { serverUrl } from "./platform";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

let token: string | null = null;
let onUnauthorized: () => void = () => {};

export function setToken(value: string | null) {
  token = value;
}

/** Called when a signed-in request comes back 401 (expired or revoked session). */
export function setUnauthorizedHandler(handler: () => void) {
  onUnauthorized = handler;
}

async function request<T>(method: string, path: string, body?: unknown, as = token): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (as) headers.Authorization = `Bearer ${as}`;
  const res = await fetch(serverUrl(path), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401 && token && as === token) {
    onUnauthorized();
    throw new ApiError(401, "Your session ended. Please sign in again.");
  }
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      message = (await res.json()).error ?? message;
    } catch {
      // Not JSON; keep the generic message.
    }
    throw new ApiError(res.status, message);
  }
  if (res.status === 204 || res.status === 202) return undefined as T;
  // Everything sealed in the answer is opened here, once, for the whole app.
  return (await openAll(await res.json())) as T;
}

const enc = encodeURIComponent;

/** Downloads a protected file (with the session token) as a blob. */
export async function fetchBlob(path: string): Promise<Blob> {
  const res = await fetch(serverUrl(path), { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (res.status === 401 && token) {
    onUnauthorized();
    throw new ApiError(401, "Your session ended. Please sign in again.");
  }
  if (!res.ok) throw new ApiError(res.status, `Could not load the file (${res.status})`);
  return res.blob();
}

/** Uploads one file to a conversation, reporting progress from 0 to 1. */
/**
 * Uploads a file already sealed on this device (end to end): the server
 * stores it unread; its name and type travel in the message that sends it.
 */
export function uploadFile(
  conversationId: number,
  sealed: Blob,
  onProgress: (fraction: number) => void,
  voice?: Voice,
) {
  const xhr = new XMLHttpRequest();
  let query = "encrypted=true";
  if (voice) query += `&voice_ms=${voice.duration_ms}&waveform=${voice.waveform.join(",")}`;
  const promise = new Promise<Attachment>((resolve, reject) => {
    xhr.open("POST", serverUrl(`/api/conversations/${conversationId}/attachments?${query}`));
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      let body: { error?: string } & Partial<Attachment> = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        // Not JSON (for example an nginx error page).
      }
      if (xhr.status === 201) resolve(body as Attachment);
      else if (xhr.status === 413) reject(new ApiError(413, "That file is too large."));
      else reject(new ApiError(xhr.status, body.error ?? `Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new ApiError(0, "Upload failed. Check your connection."));
    xhr.onabort = () => reject(new ApiError(0, "Upload cancelled."));
    xhr.send(sealed);
  });
  return { promise, abort: () => xhr.abort() };
}

/** Sends a picture as the raw request body. */
async function putImage<T>(path: string, file: File): Promise<T> {
  const res = await fetch(serverUrl(path), {
    method: "PUT",
    headers: {
      "Content-Type": file.type || "application/octet-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: file,
  });
  if (res.status === 401 && token) {
    onUnauthorized();
    throw new ApiError(401, "Your session ended. Please sign in again.");
  }
  if (res.status === 413) throw new ApiError(413, "That picture is too large (10 MB at most).");
  if (!res.ok) {
    let message = `Upload failed (${res.status})`;
    try {
      message = (await res.json()).error ?? message;
    } catch {
      // Not JSON; keep the generic message.
    }
    throw new ApiError(res.status, message);
  }
  return (await res.json()) as T;
}

export const api = {
  setAvatar: (file: File) => putImage<Profile>("/api/me/avatar", file),
  setAbout: (text: string) => request<Profile>("PUT", "/api/me/about", { text }),
  setDescription: (id: number, text: string) =>
    request<Conversation>("PUT", `/api/conversations/${id}/description`, { text }),
  removeAvatar: () => request<Profile>("DELETE", "/api/me/avatar"),
  setGroupAvatar: (id: number, file: File) => putImage<Conversation>(`/api/conversations/${id}/avatar`, file),
  removeGroupAvatar: (id: number) => request<Conversation>("DELETE", `/api/conversations/${id}/avatar`),

  register: (username: string, password: string, keys: AccountKeys) =>
    request<AuthResponse>("POST", "/api/register", { username, password, keys }),
  prelogin: (username: string) =>
    request<{ kdf: "legacy" | "v1"; salt: string }>("GET", `/api/prelogin/${enc(username)}`),
  myKey: () =>
    request<{ kdf: "legacy" | "v1"; salt: string | null; public_key: string | null; key_box: string | null }>(
      "GET",
      "/api/me/key",
    ),
  /** `as`: the session just made (signing in sets the token only after this). */
  setupKeys: (password: string, new_password: string, keys: AccountKeys, as?: string) =>
    request<void>("POST", "/api/me/key", { password, new_password, keys }, as),
  recoverKey: (username: string, code: string) =>
    request<{ key_box: string }>("POST", "/api/recover/key", { username, code }),
  conversationKeys: (id: number) =>
    request<{ current: number | null; newest: number; keys: { epoch: number; wrapped: string }[] }>(
      "GET",
      `/api/conversations/${id}/keys`,
    ),
  addConversationKey: (id: number, epoch: number, keys: { username: string; wrapped: string }[]) =>
    request<void>("POST", `/api/conversations/${id}/keys`, { epoch, keys }),
  memberKeys: (id: number) =>
    request<{ username: string; public_key: string | null }[]>("GET", `/api/conversations/${id}/member-keys`),
  login: (username: string, password: string) => request<AuthResponse>("POST", "/api/login", { username, password }),
  devices: () => request<Device[]>("GET", "/api/me/devices"),
  signOutDevice: (id: string) => request<void>("DELETE", `/api/me/devices/${enc(id)}`),
  linkStart: (public_key: string) => request<LinkStart>("POST", "/api/link/start", { public_key }),
  /** Undefined while the phone has not approved yet; the session once it has. */
  linkPoll: (code: string, secret: string) =>
    request<AuthResponse | undefined>("POST", "/api/link/poll", { code, secret }, null),
  linkPeek: (code: string) => request<{ device: string; public_key: string | null }>("GET", `/api/link/${enc(code)}`),
  linkApprove: (code: string, key_box: string) => request<void>("POST", `/api/link/${enc(code)}/approve`, { key_box }),
  linkDecline: (code: string) => request<void>("POST", `/api/link/${enc(code)}/decline`),
  shareLocation: (id: number, body: string, liveMinutes?: number) =>
    request<Message>("POST", `/api/conversations/${id}/location`, { body, live_minutes: liveMinutes ?? null }),
  moveLocation: (messageId: number, body: string) =>
    request<Message>("PUT", `/api/message/${messageId}/location`, { body }),
  stopLocation: (messageId: number) => request<Message>("DELETE", `/api/message/${messageId}/location`),
  recover: (username: string, code: string, new_password: string, salt?: string, key_box?: string) =>
    request<AuthResponse>("POST", "/api/recover", { username, code, new_password, salt, key_box }),
  recoveryStatus: () => request<{ left: number }>("GET", "/api/me/recovery-codes"),
  newRecoveryCodes: (password: string, codes: { verifier: string; key_box: string }[] = []) =>
    request<{ codes: string[] }>("POST", "/api/me/recovery-codes", { password, codes }),
  /** Signs out the given session (the current one may already be cleared). */
  logoutAs: (session: string) => request<void>("POST", "/api/logout", undefined, session),

  pushInfo: () => request<{ public_key: string | null; app?: boolean }>("GET", "/api/push"),
  appPushSubscribe: (token: string, key: string) => request<void>("PUT", "/api/push/app", { token, key }),
  appPushUnsubscribeAs: (session: string, token: string) =>
    request<void>("DELETE", "/api/push/app", { token }, session),
  pushSubscribe: (sub: { endpoint: string; keys: { p256dh: string; auth: string } }) =>
    request<void>("PUT", "/api/push/subscription", sub),
  pushUnsubscribeAs: (session: string, endpoint: string) =>
    request<void>("DELETE", "/api/push/subscription", { endpoint }, session),

  me: () => request<Profile>("GET", "/api/me"),
  wsTicket: () => request<{ ticket: string }>("POST", "/api/ws-ticket"),
  iceServers: () => request<{ ice_servers: IceServer[] }>("GET", "/api/calls/ice"),
  fileLink: (id: number, thumb: boolean) =>
    request<{ url: string }>("GET", `/api/attachments/${id}/link?thumb=${thumb}`),
  report: (req: {
    message_id?: number;
    username?: string;
    reason: string;
    note: string;
    block: boolean;
    quoted?: string;
  }) => request<void>("POST", "/api/reports", req),
  reports: (status: "open" | "dismissed" | "actioned" | "all") =>
    request<ReportView[]>("GET", `/api/admin/reports?status=${status}`),
  resolveReport: (id: number, action: "dismiss" | "delete_message" | "suspend") =>
    request<void>("POST", `/api/admin/reports/${id}/resolve`, { action }),
  unsuspend: (username: string) => request<void>("POST", `/api/admin/users/${enc(username)}/unsuspend`),
  changePassword: (current_password: string, new_password: string, salt?: string, key_box?: string) =>
    request<void>("POST", "/api/me/password", { current_password, new_password, salt, key_box }),
  sessions: () => request<{ others: number }>("GET", "/api/me/sessions"),
  signOutOthers: () => request<{ others: number }>("POST", "/api/me/sessions/sign-out-others"),
  deleteAccount: (password: string) => request<void>("DELETE", "/api/me", { password }),
  newHandle: () => request<Profile>("POST", "/api/me/handle"),
  newInvite: () => request<Profile>("POST", "/api/me/invite"),
  invites: () => request<InviteLink[]>("GET", "/api/me/invites"),
  createInvite: (max_uses: number | null, expires_in_hours: number | null) =>
    request<InviteLink>("POST", "/api/me/invites", { max_uses, expires_in_hours }),
  revokeInvite: (code: string) => request<void>("DELETE", `/api/me/invites/${enc(code)}`),

  contacts: () => request<ContactList>("GET", "/api/contacts"),
  requestContact: (handle: string, note: string) =>
    request<RequestResult>("POST", "/api/contacts/requests", { handle, note: note.trim() || null }),
  setBoundaries: (user: string, boundaries: Boundaries) =>
    request<void>("PUT", `/api/contacts/${enc(user)}/boundaries`, boundaries),
  accept: (user: string) => request<void>("POST", `/api/contacts/${enc(user)}/accept`),
  decline: (user: string) => request<void>("POST", `/api/contacts/${enc(user)}/decline`),
  remove: (user: string) => request<void>("DELETE", `/api/contacts/${enc(user)}`),
  block: (user: string) => request<void>("PUT", `/api/contacts/${enc(user)}/block`),
  unblock: (user: string) => request<void>("DELETE", `/api/contacts/${enc(user)}/block`),

  invite: (code: string) => request<InvitePreview>("GET", `/api/invites/${enc(code)}`),
  acceptInvite: (code: string) => request<RequestResult>("POST", `/api/invites/${enc(code)}`),

  conversations: () => request<Conversation[]>("GET", "/api/conversations"),
  conversation: (id: number) => request<Conversation>("GET", `/api/conversations/${id}`),
  openDirect: (username: string) => request<Conversation>("POST", "/api/conversations/direct", { username }),
  createGroup: (title: string, members: string[]) => request<Conversation>("POST", "/api/groups", { title, members }),
  renameGroup: (id: number, title: string) => request<Conversation>("PATCH", `/api/conversations/${id}`, { title }),
  addMember: (id: number, username: string) =>
    request<Conversation>("POST", `/api/conversations/${id}/members`, { username }),
  removeMember: (id: number, username: string) =>
    request<void>("DELETE", `/api/conversations/${id}/members/${enc(username)}`),
  history: (id: number, before?: number, limit = 50) =>
    request<Message[]>("GET", `/api/conversations/${id}/messages?limit=${limit}${before ? `&before=${before}` : ""}`),
  send: (
    id: number,
    body: string,
    replyTo?: number,
    attachments: number[] = [],
    clientKey?: string,
    mentions: string[] = [],
  ) =>
    request<Message>("POST", `/api/conversations/${id}/messages`, {
      body,
      reply_to: replyTo ?? null,
      attachments,
      client_key: clientKey ?? null,
      mentions,
    }),
  markRead: (id: number, upTo: number) => request<void>("POST", `/api/conversations/${id}/read`, { up_to: upTo }),
  react: (id: number, emoji: string) => request<Message>("PUT", `/api/message/${id}/reaction`, { emoji }),
  unreact: (id: number) => request<Message>("DELETE", `/api/message/${id}/reaction`),
  keep: (id: number) => request<Message>("PUT", `/api/message/${id}/keep`),
  unkeep: (id: number) => request<Message>("DELETE", `/api/message/${id}/keep`),
  kept: (id: number) => request<Message[]>("GET", `/api/conversations/${id}/kept`),
  setChatColor: (id: number, color: string | null) =>
    request<Conversation>("PUT", `/api/conversations/${id}/color`, { color }),
  setFade: (id: number, seconds: number | null) =>
    request<Conversation>("PUT", `/api/conversations/${id}/fade`, { seconds }),
  search: (q: string, conversation?: number, before?: number) =>
    request<Message[]>(
      "GET",
      `/api/search?q=${enc(q)}${conversation ? `&conversation=${conversation}` : ""}${before ? `&before=${before}` : ""}`,
    ),
  pin: (id: number) => request<Message>("PUT", `/api/message/${id}/pin`),
  unpin: (id: number) => request<Message>("DELETE", `/api/message/${id}/pin`),
  media: (id: number, kind: MediaKind, before?: number) =>
    request<Message[]>("GET", `/api/conversations/${id}/media?kind=${kind}${before ? `&before=${before}` : ""}`),
  createPoll: (id: number, poll: { kind: Poll["kind"]; question: string; items: string[]; multiple: boolean }) =>
    request<Message>("POST", `/api/conversations/${id}/polls`, poll),
  vote: (pollId: number, items: number[]) => request<Message>("PUT", `/api/polls/${pollId}/vote`, { items }),
  closePoll: (pollId: number) => request<Message>("POST", `/api/polls/${pollId}/close`),
  addItem: (pollId: number, text: string) => request<Message>("POST", `/api/polls/${pollId}/items`, { text }),
  setDone: (itemId: number, done: boolean) => request<Message>("PUT", `/api/poll-items/${itemId}`, { done }),
  removeItem: (itemId: number) => request<Message>("DELETE", `/api/poll-items/${itemId}`),
  scheduled: (id: number) => request<ScheduledMessage[]>("GET", `/api/conversations/${id}/scheduled`),
  schedule: (id: number, body: string, sendAt: number, replyTo?: number) =>
    request<ScheduledMessage[]>("POST", `/api/conversations/${id}/scheduled`, {
      body,
      send_at: sendAt,
      reply_to: replyTo ?? null,
    }),
  reschedule: (id: number, sendAt: number) =>
    request<ScheduledMessage[]>("PUT", `/api/scheduled/${id}`, { send_at: sendAt }),
  cancelScheduled: (id: number) => request<void>("DELETE", `/api/scheduled/${id}`),
  sendScheduledNow: (id: number) => request<void>("POST", `/api/scheduled/${id}/send`),
  edit: (id: number, body: string, mentions: string[] = []) =>
    request<Message>("PATCH", `/api/message/${id}`, { body, mentions }),
  deleteMessage: (id: number) => request<Message>("DELETE", `/api/message/${id}`),
  setPresence: (show: boolean) => request<void>("PUT", "/api/me/presence", { show }),
  setReceipts: (show: boolean) => request<void>("PUT", "/api/me/receipts", { show }),
  calm: () => request<CalmSettings>("GET", "/api/me/calm"),
  setQuietHours: (hours: { enabled: boolean; start: string; end: string; timezone: string }) =>
    request<CalmSettings>("PUT", "/api/me/calm/quiet-hours", hours),
  pause: (minutes: number) => request<CalmSettings>("POST", "/api/me/calm/pause", { minutes }),
  setDigest: (enabled: boolean, time: string, timezone: string) =>
    request<CalmSettings>("PUT", "/api/me/calm/digest", { enabled, time, timezone }),
  setMentionsBreakThrough: (on: boolean) =>
    request<CalmSettings>("PUT", "/api/me/calm/mentions", { break_through: on }),
  addBreakThrough: (user: string) => request<CalmSettings>("PUT", `/api/me/calm/break-through/${enc(user)}`),
  removeBreakThrough: (user: string) => request<CalmSettings>("DELETE", `/api/me/calm/break-through/${enc(user)}`),
};

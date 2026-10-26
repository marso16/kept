// End-to-end encryption on this device: my private key, the chats' keys, and
// opening everything sealed that comes from the server (or sealing what
// goes to it). Keys live in IndexedDB ("kept-keys"), where the service
// worker can also find chat keys to show notifications; signing out wipes it.

import { ApiError, api } from "./api";
import {
  type Payload,
  SEALED_PREFIX,
  chatKeyFrom,
  lockChatKey,
  newChatKey,
  open,
  seal,
  sealedTarget,
  unlockChatKey,
} from "./crypto";
import type { Attachment, Message } from "./types";

// ---------- storage ----------

const DB = "kept-keys";
const STORE = "keys";
let db: Promise<IDBDatabase> | null = null;

function idb(): Promise<IDBDatabase> {
  db ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return db;
}

async function run<T>(mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const store = (await idb()).transaction(STORE, mode).objectStore(STORE);
  return new Promise((resolve, reject) => {
    const req = work(store);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const get = <T>(key: string) => run<T | undefined>("readonly", (s) => s.get(key) as IDBRequest<T | undefined>);
const put = (key: string, value: unknown) => run("readwrite", (s) => s.put(value, key));

// ---------- my keys ----------

interface Mine {
  username: string;
  privateKey: CryptoKey;
  publicKey: string;
}

let mine: Mine | null = null;

// Sealing and opening wait until this device's keys are loaded (the app
// shows the chats from its offline copy before that).
let markReady: () => void = () => {};
let ready = new Promise<void>((resolve) => (markReady = resolve));

/** Loads my keys for this account from the device; false if it has none. */
export async function loadMyKeys(username: string): Promise<boolean> {
  if (mine?.username === username) return true;
  try {
    const saved = await get<Mine>(`account:${username.toLowerCase()}`);
    if (saved?.privateKey) {
      mine = { ...saved, username };
      markReady();
      return true;
    }
  } catch {
    // No storage: keys must be opened again with the password each time.
  }
  return false;
}

export async function saveMyKeys(username: string, privateKey: CryptoKey, publicKey: string) {
  mine = { username, privateKey, publicKey };
  markReady();
  try {
    await put(`account:${username.toLowerCase()}`, { username, privateKey, publicKey });
  } catch {
    // Kept for this visit only.
  }
}

export function myKeys(): Mine {
  if (!mine) throw new Error("this device has no keys yet");
  return mine;
}

export const hasMyKeys = () => mine !== null;

/** Signing out: nothing of the keys stays on this device. */
export async function forgetKeys() {
  mine = null;
  ready = new Promise<void>((resolve) => (markReady = resolve));
  chatKeys.clear();
  current.clear();
  try {
    await run("readwrite", (s) => s.clear());
  } catch {
    // Nothing was stored.
  }
}

// ---------- chat keys ----------

const chatKeys = new Map<string, Promise<CryptoKey | null>>();
const current = new Map<number, Promise<{ epoch: number; key: CryptoKey }>>();

/** Unlocks every key of the chat I have, keeping them (the newest is current). */
async function fetchChatKeys(chat: number) {
  await ready;
  const res = await api.conversationKeys(chat);
  const { privateKey } = myKeys();
  for (const k of res.keys) {
    const id = `${chat}:${k.epoch}`;
    if (chatKeys.has(id)) continue;
    const raw = unlockChatKey(privateKey, k.wrapped);
    chatKeys.set(
      id,
      raw.then(
        async (bytes) => {
          // The service worker opens notifications with these.
          await put(`chat:${id}`, bytes).catch(() => {});
          return chatKeyFrom(bytes);
        },
        () => null,
      ),
    );
  }
  return res;
}

/** The key for a chat's epoch, or null if this account never had it. */
export async function chatKey(chat: number, epoch: number): Promise<CryptoKey | null> {
  const id = `${chat}:${epoch}`;
  let found = chatKeys.get(id);
  if (!found) {
    const raw = await get<Uint8Array<ArrayBuffer>>(`chat:${id}`).catch(() => undefined);
    if (raw) {
      found = chatKeyFrom(raw);
      chatKeys.set(id, found);
    } else {
      // Not cached when missing: a lost connection now must not hide it later.
      await fetchChatKeys(chat).catch(() => {});
      found = chatKeys.get(id) ?? Promise.resolve(null);
    }
  }
  return found;
}

/** The key new messages in this chat must use, made (and shared with everyone in it) if needed. */
function currentKey(chat: number): Promise<{ epoch: number; key: CryptoKey }> {
  let found = current.get(chat);
  if (!found) {
    found = findOrMakeKey(chat);
    current.set(chat, found);
    found.catch(() => current.delete(chat));
  }
  return found;
}

async function findOrMakeKey(chat: number, tries = 3): Promise<{ epoch: number; key: CryptoKey }> {
  const res = await fetchChatKeys(chat);
  if (res.current !== null) {
    const key = await chatKey(chat, res.current);
    if (key) return { epoch: res.current, key };
  }
  // A new key: everyone in the chat needs keys of their own first.
  const members = await api.memberKeys(chat);
  const missing = members.filter((m) => !m.public_key).map((m) => m.username);
  if (missing.length) {
    throw new ApiError(
      409,
      `${missing.join(", ")} ${missing.length === 1 ? "needs" : "need"} to open the updated Kept once before you can write here.`,
    );
  }
  await notePeerKeys(members);
  const { key, raw } = await newChatKey();
  const epoch = res.newest + 1;
  const keys = await Promise.all(
    members.map(async (m) => ({ username: m.username, wrapped: await lockChatKey(raw, m.public_key!) })),
  );
  try {
    await api.addConversationKey(chat, epoch, keys);
  } catch (e) {
    // Someone else made one at the same moment, or the members changed: look again.
    if (e instanceof ApiError && e.status === 409 && tries > 1) return findOrMakeKey(chat, tries - 1);
    throw e;
  }
  chatKeys.set(`${chat}:${epoch}`, Promise.resolve(key));
  await put(`chat:${chat}:${epoch}`, raw).catch(() => {});
  return { epoch, key };
}

/**
 * Seals with the chat's current key and runs `send`; if the server says the
 * key changed (someone joined or left), seals again with the new one.
 */
export async function withSealed<T>(chat: number, send: (sealWith: (p: Payload) => Promise<string>) => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    const { epoch, key } = await currentKey(chat);
    try {
      return await send((payload) => seal(chat, epoch, key, payload));
    } catch (e) {
      if (attempt < 2 && e instanceof ApiError && e.status === 409) {
        current.delete(chat);
        continue;
      }
      throw e;
    }
  }
}

/** Forget the current key of a chat (its members changed). */
export const membersChanged = (chat: number) => current.delete(chat);

// ---------- opening what the server sends ----------

export async function openSealed(sealed: string): Promise<Payload | null> {
  const target = sealedTarget(sealed);
  if (!target) return null;
  try {
    const key = await chatKey(target.chat, target.epoch);
    return key ? await open(sealed, key) : null;
  } catch {
    return null;
  }
}

/** File keys (and what the files are) from opened messages, by attachment id. */
const files = new Map<number, Attachment>();
export const sealedFile = (id: number) => files.get(id);

function applyToMessage(m: Message, payload: Payload | null) {
  if (!payload) {
    m.body = "";
    m.unreadable = true;
    return;
  }
  m.body = payload.t;
  for (const f of payload.a ?? []) {
    const a = m.attachments.find((x) => x.id === f.id);
    if (!a) continue;
    Object.assign(a, {
      name: f.name,
      mime: f.mime,
      size: f.size,
      width: f.w ?? null,
      height: f.h ?? null,
      has_thumb: f.mime.startsWith("image/"),
      key: f.k,
      preview: f.th,
    });
    files.set(a.id, a);
  }
  if (payload.l && m.location) {
    Object.assign(m.location, { lat_e6: payload.l.lat, lon_e6: payload.l.lon, accuracy_m: payload.l.acc });
  }
}

const isMessage = (v: Record<string, unknown>): v is Message & Record<string, unknown> =>
  typeof v.conversation_id === "number" && typeof v.body === "string" && Array.isArray(v.attachments);

/**
 * Opens every sealed thing in what the server sent, in place: message
 * bodies (with their files and places), reply previews, poll questions and
 * items, scheduled messages. What cannot be opened is marked unreadable.
 */
export async function openAll<T>(value: T): Promise<T> {
  const work: Promise<void>[] = [];
  const visit = (node: unknown) => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    for (const [field, v] of Object.entries(obj)) {
      if (typeof v === "string" && v.startsWith(SEALED_PREFIX)) {
        work.push(
          openSealed(v).then((p) => {
            if (field === "body" && isMessage(obj)) applyToMessage(obj, p);
            else if (field === "body" && "from" in obj && "deleted" in obj) {
              // A reply's preview of the message it answers.
              obj.body = p ? (p.t || (p.a?.length ? "Attachment" : p.l ? "Location" : "")).slice(0, 160) : "";
            } else obj[field] = p ? p.t : "";
          }),
        );
      } else if (v && typeof v === "object") {
        visit(v);
      }
    }
  };
  visit(value);
  await Promise.all(work);
  return value;
}

// ---------- people's keys ----------

/**
 * Remembers each person's public key when first seen (on this device); a
 * different key later means their account was made again, or someone is
 * in between. Calls back with who changed.
 */
let onKeyChange: (names: string[]) => void = () => {};
export const setKeyChangeHandler = (handler: (names: string[]) => void) => (onKeyChange = handler);

export async function notePeerKeys(members: { username: string; public_key: string | null }[]) {
  const changed: string[] = [];
  for (const m of members) {
    if (!m.public_key || m.username === mine?.username) continue;
    const id = `peer:${m.username.toLowerCase()}`;
    const seen = await get<string>(id).catch(() => undefined);
    if (seen && seen !== m.public_key) changed.push(m.username);
    if (seen !== m.public_key) await put(id, m.public_key).catch(() => {});
  }
  if (changed.length) onKeyChange(changed);
}

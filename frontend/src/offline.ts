// Works offline: a copy of the chat list and recent messages on this device,
// so Kept opens straight to them (even with no signal), and an outbox for
// messages written while offline. Kept in IndexedDB, one entry per account;
// signing out removes it.

import type { SealedFile } from "./crypto";
import type { ContactList, Conversation, Message, Profile } from "./types";

export interface Snapshot {
  profile: Profile | null;
  contacts: ContactList;
  convos: Conversation[];
  /** Recent messages of the most recent chats. */
  messages: Record<number, Message[]>;
  saved_at: number;
}

/** A text message waiting to go out; `key` makes sending it again safe. */
export interface OutboxItem {
  key: string;
  conversation_id: number;
  body: string;
  reply_to: number | null;
  created: number;
  /** Uploaded files it carries, with their keys (sealed with the text when sent). */
  attachments?: number[];
  files?: SealedFile[];
  /** Who a group message mentions. */
  mentions?: string[];
  /** Set when the server refused it (it will not be retried by itself). */
  failed?: string;
}

/** How much is kept: the newest chats, and the newest messages of each. */
export const SNAPSHOT_CHATS = 30;
export const SNAPSHOT_MESSAGES = 40;

const DB = "kept-offline";
const STORE = "accounts";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

let db: Promise<IDBDatabase> | null = null;

async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  db ??= open();
  const store = (await db).transaction(STORE, mode).objectStore(STORE);
  return new Promise((resolve, reject) => {
    const req = work(store);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Storage can be missing or refused (private windows, old browsers); then the
// app simply works online only, as before.
async function get<T>(key: string): Promise<T | null> {
  try {
    return ((await run("readonly", (s) => s.get(key))) as T | undefined) ?? null;
  } catch {
    return null;
  }
}

async function put(key: string, value: unknown) {
  try {
    await run("readwrite", (s) => s.put(value, key));
  } catch {
    // Not kept; nothing else to do.
  }
}

export const loadSnapshot = (username: string) => get<Snapshot>(`snap:${username}`);
export const saveSnapshot = (username: string, snap: Snapshot) => put(`snap:${username}`, snap);
export const loadOutbox = async (username: string) => (await get<OutboxItem[]>(`outbox:${username}`)) ?? [];
export const saveOutbox = (username: string, items: OutboxItem[]) => put(`outbox:${username}`, items);

/** Forgets everything kept for this account on this device. */
export async function clearOffline(username: string) {
  try {
    await run("readwrite", (s) => s.delete(`snap:${username}`));
    await run("readwrite", (s) => s.delete(`outbox:${username}`));
  } catch {
    // Nothing was kept.
  }
}

export function newKey(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

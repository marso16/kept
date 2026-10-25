// Drafts that wait: unsent text stays in each chat when you switch chats or
// reload. Kept on this device only, and removed when you sign out.

import { getState, setState } from "./store";

const key = (username: string) => `drafts:${username}`;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

/** On sign-in: this account's drafts from the last visit. */
export function loadDrafts(username: string) {
  try {
    const raw = localStorage.getItem(key(username));
    const drafts = raw ? (JSON.parse(raw) as Record<number, string>) : {};
    setState({ drafts: typeof drafts === "object" && drafts ? drafts : {} });
  } catch {
    setState({ drafts: {} });
  }
}

export function setDraft(id: number, text: string) {
  const drafts = { ...getState().drafts };
  if (text.trim()) drafts[id] = text;
  else delete drafts[id];
  setState({ drafts });
  // Typing fast should not write to storage on every key.
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(persist, 400);
}

function persist() {
  saveTimer = null;
  const username = getState().session?.username;
  if (!username) return;
  try {
    const { drafts } = getState();
    if (Object.keys(drafts).length) localStorage.setItem(key(username), JSON.stringify(drafts));
    else localStorage.removeItem(key(username));
  } catch {
    // Storage full or blocked: the draft just lives until the page closes.
  }
}

/** On sign-out: someone else may use this device next. */
export function clearDrafts(username: string | undefined) {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  if (!username) return;
  try {
    localStorage.removeItem(key(username));
  } catch {
    // Nothing stored.
  }
}

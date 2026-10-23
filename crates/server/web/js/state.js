// Client-side state and the message cache.

export const PAGE = 50;

export const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

export const S = {
  token: store.get("token"),
  me: store.get("me"),
  convos: new Map(),   // peer -> { peer, last, unread }
  chats: new Map(),    // peer -> { list, ids, loaded, done, loading }
  current: null,
  ws: null,
  retry: 0,
  everConnected: false,
  users: [],
  fresh: new Set(),    // message ids to animate on next render
};

export function chatOf(peer) {
  let c = S.chats.get(peer);
  if (!c) {
    c = { list: [], ids: new Set(), loaded: false, done: false, loading: false };
    S.chats.set(peer, c);
  }
  return c;
}

/** Adds messages not already cached, keeping the list in id order. */
export function merge(chat, msgs) {
  let added = false;
  for (const m of msgs) {
    if (chat.ids.has(m.id)) continue;
    chat.ids.add(m.id);
    chat.list.push(m);
    added = true;
  }
  if (added) chat.list.sort((a, b) => a.id - b.id);
  return added;
}

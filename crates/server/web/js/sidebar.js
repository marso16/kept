// Conversation list.

import { $, el, avatar, listTime } from "./util.js";
import { S } from "./state.js";
import { api } from "./api.js";

let onOpen = () => {};

export function initSidebar(handlers) {
  onOpen = handlers.onOpen;
  $("#search").addEventListener("input", renderSidebar);
}

export async function loadConvos() {
  const list = await api("/api/conversations");
  for (const c of list) {
    const existing = S.convos.get(c.peer);
    S.convos.set(c.peer, { peer: c.peer, last: c.last_message, unread: existing?.unread ?? 0 });
  }
  renderSidebar();
}

export function renderSidebar() {
  const q = $("#search").value.trim().toLowerCase();
  const list = [...S.convos.values()]
    .filter((c) => c.last || c.peer === S.current)
    .filter((c) => c.peer.toLowerCase().includes(q))
    .sort((a, b) => (b.last?.id ?? Infinity) - (a.last?.id ?? Infinity));

  const ul = $("#convos");
  const frag = document.createDocumentFragment();
  if (!list.length) {
    frag.append(el("li", "side-empty", q ? "No matching conversations." : "No conversations yet. Tap + to start one."));
  }
  for (const c of list) {
    const li = el("li");
    const btn = el("button", "convo" + (c.peer === S.current ? " active" : "") + (c.unread ? " unread" : ""));
    const meta = el("div", "meta");
    const top = el("div", "row");
    top.append(el("span", "name", c.peer), el("span", "when", c.last ? listTime(c.last.sent_at) : ""));
    const bottom = el("div", "row");
    const preview = c.last
      ? (c.last.from === S.me ? "You: " : "") + c.last.body.split("\n")[0]
      : "New conversation";
    bottom.append(el("span", "preview", preview));
    if (c.unread) bottom.append(el("span", "badge gradient", c.unread > 99 ? "99+" : String(c.unread)));
    meta.append(top, bottom);
    btn.append(avatar(c.peer), meta);
    btn.addEventListener("click", () => onOpen(c.peer));
    li.append(btn);
    frag.append(li);
  }
  ul.replaceChildren(frag);

  const unread = [...S.convos.values()].reduce((n, c) => n + c.unread, 0);
  document.title = unread ? `(${unread}) Messages` : "Messages";
}

// The open conversation: message rendering, history paging, incoming messages.

import { $, el, avatar, setAvatar, timeFmt, startOfDay, dayLabel, toast } from "./util.js";
import { S, PAGE, chatOf, merge } from "./state.js";
import { api } from "./api.js";
import { renderSidebar } from "./sidebar.js";

const GROUP_MS = 5 * 60 * 1000;

export async function openChat(peer) {
  S.current = peer;
  if (!S.convos.has(peer)) S.convos.set(peer, { peer, last: null, unread: 0 });
  S.convos.get(peer).unread = 0;

  $("#shell").classList.add("show-chat");
  $("#placeholder").hidden = true;
  $("#chat").hidden = false;
  $("#chat-name").textContent = peer;
  setAvatar($("#chat-avatar"), peer);
  renderSidebar();
  renderMessages({ stick: true });
  if (matchMedia("(min-width: 761px)").matches) $("#input").focus();

  const chat = chatOf(peer);
  if (!chat.loaded) {
    try {
      const msgs = await api(`/api/messages/${encodeURIComponent(peer)}?limit=${PAGE}`);
      merge(chat, msgs);
      chat.loaded = true;
      chat.done = msgs.length < PAGE;
    } catch (e) {
      toast(e.message);
    }
    if (S.current === peer) renderMessages({ stick: true });
  }
}

export function closeChat() {
  S.current = null;
  $("#shell").classList.remove("show-chat");
  $("#chat").hidden = true;
  $("#placeholder").hidden = false;
  renderSidebar();
}

/** Handles a message pushed by the server (or returned by an HTTP send). */
export function onMessage(m) {
  const peer = m.from === S.me ? m.to : m.from;
  const chat = chatOf(peer);
  if (!merge(chat, [m])) return;

  const c = S.convos.get(peer) ?? { peer, last: null, unread: 0 };
  if (!c.last || m.id >= c.last.id) c.last = m;
  const viewing = S.current === peer && !document.hidden;
  if (m.from !== S.me && !viewing) c.unread++;
  S.convos.set(peer, c);
  renderSidebar();

  if (S.current === peer) {
    S.fresh.add(m.id);
    renderMessages({ stick: m.from === S.me });
  }
}

export function renderMessages({ stick = false } = {}) {
  const box = $("#messages");
  const chat = chatOf(S.current);
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  const frag = document.createDocumentFragment();

  if (!chat.loaded && !chat.list.length) {
    const dots = el("div", "loading");
    dots.append(el("i"), el("i"), el("i"));
    frag.append(dots);
  } else if (chat.done || !chat.list.length) {
    const intro = el("div", "chat-start");
    intro.append(avatar(S.current, "xl"), el("strong", null, S.current));
    intro.append(chat.list.length
      ? `This is the beginning of your conversation with ${S.current}.`
      : `Say hi to ${S.current} 👋`);
    frag.append(intro);
  }

  let lastDay = null;
  chat.list.forEach((m, i) => {
    const day = startOfDay(m.sent_at);
    if (day !== lastDay) {
      frag.append(el("div", "day", dayLabel(m.sent_at)));
      lastDay = day;
    }
    const prev = chat.list[i - 1];
    const next = chat.list[i + 1];
    const joinsPrev = prev && prev.from === m.from && m.sent_at - prev.sent_at < GROUP_MS && startOfDay(prev.sent_at) === day;
    const joinsNext = next && next.from === m.from && next.sent_at - m.sent_at < GROUP_MS && startOfDay(next.sent_at) === day;

    const row = el("div", [
      "msg", m.from === S.me ? "out" : "in",
      joinsPrev ? "gp" : "", joinsNext ? "gn" : "",
      S.fresh.has(m.id) ? "fresh" : "",
    ].join(" "));
    const bubble = el("div", "bubble");
    bubble.title = new Date(m.sent_at).toLocaleString();
    bubble.append(el("span", "text", m.body), el("span", "time", timeFmt.format(m.sent_at)));
    row.append(bubble);
    frag.append(row);
  });

  box.replaceChildren(frag);
  S.fresh.clear();
  if (stick || nearBottom) box.scrollTop = box.scrollHeight;
}

/** Older history loads as you scroll up. */
async function loadOlder() {
  const box = $("#messages");
  if (box.scrollTop > 80 || !S.current) return;
  const peer = S.current;
  const chat = chatOf(peer);
  if (!chat.loaded || chat.done || chat.loading || !chat.list.length) return;
  chat.loading = true;
  const fromBottom = box.scrollHeight - box.scrollTop;
  try {
    const msgs = await api(`/api/messages/${encodeURIComponent(peer)}?limit=${PAGE}&before=${chat.list[0].id}`);
    chat.done = msgs.length < PAGE;
    merge(chat, msgs);
    if (S.current === peer) {
      renderMessages();
      box.scrollTop = box.scrollHeight - fromBottom;
    }
  } catch (e) {
    toast(e.message);
  } finally {
    chat.loading = false;
  }
}

export function initChat() {
  $("#back").addEventListener("click", closeChat);
  $("#messages").addEventListener("scroll", loadOlder);
  document.addEventListener("visibilitychange", () => {
    const c = S.current && S.convos.get(S.current);
    if (!document.hidden && c?.unread) {
      c.unread = 0;
      renderSidebar();
    }
  });
}

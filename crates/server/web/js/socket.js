// Live WebSocket connection, with reconnect and catch-up.

import { $, toast } from "./util.js";
import { S, PAGE, chatOf, merge } from "./state.js";
import { api } from "./api.js";
import { loadConvos } from "./sidebar.js";
import { onMessage, renderMessages } from "./chat.js";

function setOnline(on) {
  const s = $("#status");
  s.classList.toggle("online", on);
  s.textContent = on ? "Online" : "Reconnecting…";
  $("#offline").hidden = on;
}

export function connect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(S.token)}`);
  S.ws = ws;

  ws.onmessage = (e) => {
    let ev;
    try { ev = JSON.parse(e.data); } catch { return; }
    if (ev.type === "ready") {
      const reconnected = S.everConnected;
      S.everConnected = true;
      S.retry = 0;
      setOnline(true);
      if (reconnected) resync();
    } else if (ev.type === "message") {
      onMessage(ev);
    } else if (ev.type === "error") {
      toast(ev.message);
    }
  };

  ws.onclose = () => {
    if (S.ws !== ws) return;
    setOnline(false);
    const delay = Math.min(10000, 500 * 2 ** S.retry++);
    setTimeout(async () => {
      if (!S.token || S.ws !== ws) return;
      // Detects a revoked session (signs out on 401) before reconnecting.
      try { await api("/api/conversations"); } catch {}
      if (S.token && S.ws === ws) connect();
    }, delay);
  };
}

export function disconnect() {
  const ws = S.ws;
  S.ws = null;
  ws?.close();
}

/** Catches up on anything missed while disconnected. */
async function resync() {
  try {
    await loadConvos();
    if (S.current) {
      const peer = S.current;
      const msgs = await api(`/api/messages/${encodeURIComponent(peer)}?limit=${PAGE}`);
      if (merge(chatOf(peer), msgs) && S.current === peer) renderMessages();
    }
  } catch {}
}

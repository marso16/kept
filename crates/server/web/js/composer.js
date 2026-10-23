// Message input box.

import { $, toast } from "./util.js";
import { S } from "./state.js";
import { api } from "./api.js";
import { onMessage } from "./chat.js";

export function initComposer() {
  const input = $("#input");

  function resize() {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 160) + "px";
    $("#send").disabled = !input.value.trim();
  }

  input.addEventListener("input", resize);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      $("#composer").requestSubmit();
    }
  });

  $("#composer").addEventListener("submit", (e) => {
    e.preventDefault();
    const body = input.value;
    const to = S.current;
    if (!body.trim() || !to) return;
    if (S.ws?.readyState === WebSocket.OPEN) {
      S.ws.send(JSON.stringify({ type: "send", to, body }));
    } else {
      // Offline socket: fall back to HTTP so the message still goes out.
      api(`/api/messages/${encodeURIComponent(to)}`, { method: "POST", body: { body } })
        .then(onMessage)
        .catch((err) => toast(err.message));
    }
    input.value = "";
    resize();
    input.focus();
  });
}

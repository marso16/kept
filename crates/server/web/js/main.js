// Entry point: wires the modules together and boots the app.

import { $, setAvatar, toast } from "./util.js";
import { S, store } from "./state.js";
import { setUnauthorizedHandler } from "./api.js";
import { initAuth, showAuth } from "./auth.js";
import { initSidebar, loadConvos, renderSidebar } from "./sidebar.js";
import { initChat, openChat, closeChat } from "./chat.js";
import { initComposer } from "./composer.js";
import { initPicker } from "./picker.js";
import { connect, disconnect } from "./socket.js";

async function start() {
  $("#auth").hidden = true;
  $("#app").hidden = false;
  $("#me-name").textContent = S.me;
  setAvatar($("#me-avatar"), S.me);
  renderSidebar();
  try { await loadConvos(); } catch (e) { if (S.token) toast(e.message); }
  if (S.token) connect();
}

function signOut(callServer = true) {
  if (callServer && S.token) {
    fetch("/api/logout", { method: "POST", headers: { Authorization: `Bearer ${S.token}` } }).catch(() => {});
  }
  S.token = null;
  S.me = null;
  store.del("token");
  store.del("me");
  disconnect();
  S.convos.clear();
  S.chats.clear();
  S.everConnected = false;
  S.retry = 0;
  document.title = "Messages";
  closeChat();
  showAuth();
}

setUnauthorizedHandler(() => signOut(false));
initAuth({ onSignedIn: start });
initSidebar({ onOpen: openChat });
initChat();
initComposer();
initPicker({ onPick: openChat });
$("#logout").addEventListener("click", () => signOut());

if (S.token && S.me) start(); else showAuth();

// "New conversation" people picker.

import { $, el, avatar, toast } from "./util.js";
import { S } from "./state.js";
import { api } from "./api.js";

let highlighted = 0;
let onPick = () => {};

function matches() {
  const q = $("#picker-search").value.trim().toLowerCase();
  return S.users.filter((u) => u !== S.me && u.toLowerCase().includes(q));
}

function render() {
  const found = matches();
  highlighted = Math.min(highlighted, Math.max(0, found.length - 1));
  const frag = document.createDocumentFragment();
  if (!found.length) frag.append(el("li", "side-empty", S.users.length > 1 ? "No one matches that name." : "No other users yet."));
  found.forEach((u, i) => {
    const li = el("li");
    const b = el("button", "person" + (i === highlighted ? " hl" : ""));
    b.append(avatar(u, "sm"), el("span", null, u));
    b.addEventListener("click", () => pick(u));
    li.append(b);
    frag.append(li);
  });
  $("#people").replaceChildren(frag);
}

async function open() {
  $("#picker").hidden = false;
  $("#picker-search").value = "";
  highlighted = 0;
  $("#picker-search").focus();
  render();
  try {
    S.users = await api("/api/users");
    render();
  } catch (e) {
    toast(e.message);
  }
}

function close() { $("#picker").hidden = true; }

function pick(user) {
  close();
  onPick(user);
}

export function initPicker(handlers) {
  onPick = handlers.onPick;
  $("#new-chat").addEventListener("click", open);
  $("#placeholder-new").addEventListener("click", open);
  $("#picker-close").addEventListener("click", close);
  $("#picker").addEventListener("click", (e) => { if (e.target.id === "picker") close(); });
  $("#picker-search").addEventListener("input", () => { highlighted = 0; render(); });
  $("#picker-search").addEventListener("keydown", (e) => {
    const found = matches();
    if (e.key === "ArrowDown") { e.preventDefault(); highlighted = Math.min(highlighted + 1, found.length - 1); render(); }
    if (e.key === "ArrowUp") { e.preventDefault(); highlighted = Math.max(highlighted - 1, 0); render(); }
    if (e.key === "Enter" && found[highlighted]) pick(found[highlighted]);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#picker").hidden) close();
  });
}

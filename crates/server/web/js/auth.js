// Sign-in / create-account screen.

import { $ } from "./util.js";
import { S, store } from "./state.js";
import { api } from "./api.js";

let mode = "login";

function setMode(next) {
  mode = next;
  const reg = mode === "register";
  $("#mode").dataset.mode = mode;
  for (const b of $("#mode").querySelectorAll("button")) b.setAttribute("aria-selected", b.dataset.mode === mode);
  $("#auth-title").textContent = reg ? "Create your account" : "Welcome back";
  $("#auth-sub").textContent = reg ? "It only takes a few seconds." : "Sign in to pick up where you left off.";
  $("#auth-submit").textContent = reg ? "Create account" : "Sign in";
  $("#auth-hint").hidden = !reg;
  $("#password").autocomplete = reg ? "new-password" : "current-password";
  $("#auth-error").textContent = "";
}

export function showAuth() {
  $("#app").hidden = true;
  $("#auth").hidden = false;
  setMode(mode);
  $("#username").focus();
}

export function initAuth({ onSignedIn }) {
  $("#mode").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (b) setMode(b.dataset.mode);
  });

  $("#auth-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const username = $("#username").value.trim();
    const password = $("#password").value;
    const err = $("#auth-error");
    if (!username || !password) { err.textContent = "Enter a username and password."; return; }
    const btn = $("#auth-submit");
    btn.disabled = true;
    err.textContent = "";
    try {
      const r = await api(`/api/${mode}`, { method: "POST", body: { username, password } });
      S.token = r.token;
      S.me = r.username;
      store.set("token", r.token);
      store.set("me", r.username);
      $("#password").value = "";
      onSignedIn();
    } catch (ex) {
      err.textContent = ex.message === "unauthorized" ? "Incorrect username or password." : ex.message;
    } finally {
      btn.disabled = false;
    }
  });
}

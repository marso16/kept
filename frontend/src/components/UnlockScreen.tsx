import { type FormEvent, useState } from "react";
import { errorText, signOut, unlockKeys } from "../actions";
import { useStore } from "../store";
import { Wordmark } from "./Logo";

/**
 * Signed in, but this device does not have the account's keys: from before
 * end-to-end encryption, or its storage was cleared. The password opens them
 * (it stays on this device).
 */
export function UnlockScreen() {
  const username = useStore((s) => s.session?.username ?? "");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!password) return;
    setBusy(true);
    setError("");
    try {
      await unlockKeys(password);
    } catch (err) {
      const text = errorText(err);
      setError(text === "that password is not right" ? "That password is not right." : text);
      setBusy(false);
    }
  }

  return (
    <main className="unlock">
      <form className="unlock-card" onSubmit={submit}>
        <Wordmark size={24} />
        <h1>Open your messages</h1>
        <p className="hint">
          Kept now encrypts every message end to end: only the people in a chat can read it, not even Kept's server.
          Enter your password once on this device, {username}, to open your keys.
        </p>
        <label className="field">
          <span className="field-label">Password</span>
          <input
            className="input"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoFocus
          />
        </label>
        <p className="error" role="alert">
          {error}
        </p>
        <button className="btn btn-primary btn-block" disabled={busy || !password}>
          {busy ? "Opening" : "Open"}
        </button>
        <button type="button" className="auth-link" onClick={() => signOut()}>
          Sign out instead
        </button>
      </form>
    </main>
  );
}

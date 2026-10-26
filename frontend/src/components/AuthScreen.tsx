import { type FormEvent, useState } from "react";
import { errorText, signIn } from "../actions";
import { useStore } from "../store";
import { Wordmark } from "./Logo";
import { ANDROID_APK, offerAndroidApp } from "../android";

type Mode = "login" | "register";

export function AuthScreen() {
  const invite = useStore((s) => s.pendingInvite);
  const [mode, setMode] = useState<Mode>(invite ? "register" : "login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const registering = mode === "register";

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!username.trim() || !password) {
      setError("Enter a username and a password.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await signIn(mode, username.trim(), password);
    } catch (err) {
      const text = errorText(err);
      setError(text === "unauthorized" ? "That username and password do not match." : text);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth">
      <section className="auth-pitch">
        <Wordmark size={26} light />
        <h1>Talk only with people you choose.</h1>
        <ol className="auth-points">
          <li>
            <span>01</span>No public directory. Nobody can browse who is here.
          </li>
          <li>
            <span>02</span>People find you by your handle or a link you share.
          </li>
          <li>
            <span>03</span>Every new contact needs your yes before they can write.
          </li>
          <li>
            <span>04</span>No ads, no tracking, no phone number. Nothing you say is sold.
          </li>
        </ol>
        <a className="auth-privacy" href="/privacy">
          How Kept handles your data
        </a>
        {offerAndroidApp() && (
          <a className="auth-privacy" href={ANDROID_APK} download>
            Get the Android app
          </a>
        )}
      </section>

      <section className="auth-panel">
        <form className="auth-form" onSubmit={submit} noValidate>
          {invite && (
            <p className="notice">
              You opened an invite link. {registering ? "Create an account" : "Sign in"} to accept it.
            </p>
          )}
          <div className="tabs" role="tablist">
            {(["login", "register"] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={mode === m}
                className="tab"
                onClick={() => {
                  setMode(m);
                  setError("");
                }}
              >
                {m === "login" ? "Sign in" : "Create account"}
              </button>
            ))}
          </div>

          <label className="field">
            <span className="field-label">Username</span>
            <input
              className="input"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              autoFocus
            />
          </label>
          <label className="field">
            <span className="field-label">Password</span>
            <input
              className="input"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={registering ? "new-password" : "current-password"}
            />
          </label>
          {registering && (
            <p className="hint">3 to 32 letters, digits or underscores. Password of at least 8 characters.</p>
          )}
          <p className="error" role="alert">
            {error}
          </p>
          <button className="btn btn-primary btn-block" disabled={busy}>
            {busy ? "One moment" : registering ? "Create account" : "Sign in"}
          </button>
        </form>
      </section>
    </main>
  );
}

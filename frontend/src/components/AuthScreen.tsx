import { type FormEvent, useState } from "react";
import { isNative } from "../platform";
import { PhoneSignIn } from "./PhoneSignIn";
import { errorText, recoverAccount, signIn } from "../actions";
import { useStore } from "../store";
import { Wordmark } from "./Logo";
import { ANDROID_APK, offerAndroidApp } from "../android";

type Mode = "login" | "register" | "recover";

export function AuthScreen() {
  const invite = useStore((s) => s.pendingInvite);
  const linkCode = useStore((s) => s.linkCode);
  const [withPhone, setWithPhone] = useState(false);
  const [mode, setMode] = useState<Mode>(invite ? "register" : "login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const registering = mode === "register";
  const recovering = mode === "recover";

  function switchTo(m: Mode) {
    setMode(m);
    setError("");
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (recovering) {
      if (!username.trim() || !code.trim() || !password) {
        setError("Enter your username, a recovery code and a new password.");
        return;
      }
      setBusy(true);
      setError("");
      try {
        await recoverAccount(username.trim(), code.trim(), password);
      } catch (err) {
        setError(errorText(err));
        setBusy(false);
      }
      return;
    }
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
        {withPhone ? (
          <div className="auth-form">
            <PhoneSignIn onCancel={() => setWithPhone(false)} />
          </div>
        ) : (
          <form className="auth-form" onSubmit={submit} noValidate>
            {linkCode && (
              <p className="notice">
                A computer wants to sign in to your account. Sign in on this device first, then you will be asked to say
                yes.
              </p>
            )}
            {invite && (
              <p className="notice">
                You opened an invite link. {registering ? "Create an account" : "Sign in"} to accept it.
              </p>
            )}
            {recovering ? (
              <div className="auth-recover-head">
                <h2>Forgot your password?</h2>
                <p className="hint">
                  Use one of the recovery codes you saved when you made your account. You choose a new password, and
                  every device signed in to your account is signed out.
                </p>
              </div>
            ) : (
              <div className="tabs" role="tablist">
                {(["login", "register"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    role="tab"
                    aria-selected={mode === m}
                    className="tab"
                    onClick={() => switchTo(m)}
                  >
                    {m === "login" ? "Sign in" : "Create account"}
                  </button>
                ))}
              </div>
            )}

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
            {recovering && (
              <label className="field">
                <span className="field-label">Recovery code</span>
                <input
                  className="input recovery-input"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  placeholder="xxxx-xxxx-xxxx-xxxx"
                  autoComplete="one-time-code"
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </label>
            )}
            <label className="field">
              <span className="field-label">{recovering ? "New password" : "Password"}</span>
              <input
                className="input"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete={registering || recovering ? "new-password" : "current-password"}
              />
            </label>
            {registering && (
              <p className="hint">3 to 32 letters, digits or underscores. Password of at least 8 characters.</p>
            )}
            {recovering && <p className="hint">At least 8 characters.</p>}
            <p className="error" role="alert">
              {error}
            </p>
            <button className="btn btn-primary btn-block" disabled={busy}>
              {busy ? "One moment" : registering ? "Create account" : recovering ? "Set new password" : "Sign in"}
            </button>
            {mode === "login" && (
              <button type="button" className="auth-link" onClick={() => switchTo("recover")}>
                Forgot your password?
              </button>
            )}
            {recovering && (
              <button type="button" className="auth-link" onClick={() => switchTo("login")}>
                Back to sign in
              </button>
            )}
            {mode === "login" && !isNative && !linkCode && (
              <button type="button" className="auth-phone" onClick={() => setWithPhone(true)}>
                Sign in with your phone instead
              </button>
            )}
          </form>
        )}
      </section>
    </main>
  );
}

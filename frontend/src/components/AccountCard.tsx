import { type FormEvent, useEffect, useState } from "react";
import { changePassword, deleteAccount, downloadMyData, errorText, signOutOthers } from "../actions";
import { api } from "../api";
import { ConfirmButton } from "./ConfirmButton";

/** Password, devices, data export and account deletion. */
export function AccountCard() {
  return (
    <>
      <PasswordSection />
      <DevicesSection />
      <section className="card">
        <h3 className="section-title">Your data</h3>
        <p className="hint">
          A file with your profile, contacts and every conversation you are in. Files are listed by name and size.
        </p>
        <div className="card-actions">
          <button className="btn" onClick={() => void downloadMyData()}>
            Download my data
          </button>
        </div>
      </section>
      <DeleteSection />
    </>
  );
}

function PasswordSection() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (next !== again) {
      setResult({ ok: false, text: "The new passwords do not match." });
      return;
    }
    setBusy(true);
    setResult(null);
    try {
      await changePassword(current, next);
      setCurrent("");
      setNext("");
      setAgain("");
      setResult({ ok: true, text: "Password changed. Your other devices were signed out." });
    } catch (err) {
      setResult({ ok: false, text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <h3 className="section-title">Password</h3>
      <form className="stack" onSubmit={submit}>
        <input
          className="input"
          type="password"
          placeholder="Current password"
          autoComplete="current-password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
        />
        <input
          className="input"
          type="password"
          placeholder="New password (8 or more characters)"
          autoComplete="new-password"
          value={next}
          onChange={(e) => setNext(e.target.value)}
        />
        <input
          className="input"
          type="password"
          placeholder="New password again"
          autoComplete="new-password"
          value={again}
          onChange={(e) => setAgain(e.target.value)}
        />
        {result && <p className={result.ok ? "hint" : "error"}>{result.text}</p>}
        <div className="card-actions">
          <button className="btn" disabled={busy || !current || next.length < 8 || !again}>
            Change password
          </button>
        </div>
      </form>
    </section>
  );
}

function DevicesSection() {
  const [others, setOthers] = useState<number | null>(null);
  useEffect(() => {
    api.sessions().then(
      (s) => setOthers(s.others),
      () => setOthers(null),
    );
  }, []);

  return (
    <section className="card">
      <h3 className="section-title">Devices</h3>
      <p className="hint">
        {others === null
          ? "Checking..."
          : others === 0
            ? "You are only signed in here."
            : `You are also signed in on ${others} other ${others === 1 ? "device" : "devices"}.`}
      </p>
      {others !== null && others > 0 && (
        <div className="card-actions">
          <ConfirmButton
            className="btn"
            label="Sign out other devices"
            confirmLabel="Sign them all out?"
            onConfirm={async () => {
              await signOutOthers();
              setOthers(0);
            }}
          />
        </div>
      )}
    </section>
  );
}

function DeleteSection() {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function remove() {
    setBusy(true);
    setError("");
    try {
      await deleteAccount(password);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  return (
    <section className="card card-danger">
      <h3 className="section-title">Delete account</h3>
      <p className="hint">
        Deletes your account, every message you sent, your files, your contacts and your direct chats. You leave all
        groups. This cannot be undone.
      </p>
      {open ? (
        <div className="stack">
          <input
            className="input"
            type="password"
            placeholder="Your password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoFocus
          />
          {error && <p className="error">{error}</p>}
          <div className="card-actions">
            {password && !busy ? (
              <ConfirmButton
                className="btn btn-danger"
                label="Delete my account"
                confirmLabel="Delete forever?"
                onConfirm={() => void remove()}
              />
            ) : (
              <button className="btn btn-danger" disabled>
                {busy ? "Deleting" : "Delete my account"}
              </button>
            )}
            <button
              className="btn btn-quiet"
              onClick={() => {
                setOpen(false);
                setPassword("");
                setError("");
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="card-actions">
          <button className="btn btn-danger" onClick={() => setOpen(true)}>
            Delete account
          </button>
        </div>
      )}
    </section>
  );
}

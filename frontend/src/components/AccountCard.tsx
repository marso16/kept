import { type FormEvent, useEffect, useState } from "react";
import { changePassword, deleteAccount, downloadMyData, errorText, signOutOthers, toast } from "../actions";
import { api } from "../api";
import { lastSeen } from "../format";
import { SERVER, isNative } from "../platform";
import { setState, useStore } from "../store";
import type { Device } from "../types";
import { ConfirmButton } from "./ConfirmButton";
import { RecoverySection } from "./RecoveryCodes";

/** Password, devices, data export and account deletion. */
export function AccountCard() {
  return (
    <>
      <PasswordSection />
      <RecoverySection />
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
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const load = () =>
    api.devices().then(
      (d) => setDevices(d),
      () => setDevices(null),
    );
  useEffect(() => {
    void load();
  }, []);
  // A computer just approved from here shows up in the list.
  const linkCode = useStore((s) => s.linkCode);
  useEffect(() => {
    if (!linkCode) void load();
  }, [linkCode]);

  const others = devices?.filter((d) => !d.current) ?? [];

  async function signIn(e: FormEvent) {
    e.preventDefault();
    setError("");
    try {
      await api.linkPeek(code);
      setState({ linkCode: code });
      setCode("");
    } catch (err) {
      setError(errorText(err));
    }
  }

  return (
    <section className="card">
      <h3 className="section-title">Devices</h3>
      {devices === null ? (
        <p className="hint">Checking...</p>
      ) : (
        <ul className="devices">
          {devices.map((d) => (
            <li key={d.id} className="device">
              <span className="device-text">
                <span className="device-name">
                  {d.label}
                  {d.current && <span className="tag">This device</span>}
                </span>
                <span className="device-when">
                  {d.current ? `Signed in ${lastSeen(d.signed_in_at)}` : `Last used ${lastSeen(d.last_seen)}`}
                </span>
              </span>
              {!d.current && (
                <ConfirmButton
                  className="btn btn-small"
                  label="Sign out"
                  confirmLabel="Sure?"
                  onConfirm={async () => {
                    await api.signOutDevice(d.id).catch((err) => toast(errorText(err)));
                    void load();
                  }}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      {others.length > 1 && (
        <div className="card-actions">
          <ConfirmButton
            className="btn btn-quiet"
            label="Sign out all other devices"
            confirmLabel="Sign them all out?"
            onConfirm={async () => {
              await signOutOthers();
              void load();
            }}
          />
        </div>
      )}

      <h4 className="subsection-title">Sign in on a computer</h4>
      <p className="hint">
        On the computer, open {isNative ? SERVER.replace("https://", "") : location.host} and choose Sign in with your
        phone. Scan its code with your camera, or type it here.
      </p>
      <form className="device-link" onSubmit={signIn}>
        <input
          className="input"
          placeholder="ABCD-1234"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          autoCapitalize="characters"
          autoComplete="off"
          spellCheck={false}
          aria-label="Code shown on the computer"
        />
        <button className="btn btn-primary" disabled={code.replace(/[^a-z0-9]/gi, "").length < 8}>
          Continue
        </button>
      </form>
      {error && <p className="error">{error}</p>}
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

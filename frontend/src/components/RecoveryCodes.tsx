import { type FormEvent, useEffect, useState } from "react";
import { newRecoveryCodes } from "../account";
import { copy, errorText } from "../actions";
import { api } from "../api";
import { useBackClose } from "../back";
import { isNative } from "../platform";
import { setState, useStore } from "../store";

/** The codes with ways to keep them: copy, and on the web a text file. */
function CodeList({ codes, username }: { codes: string[]; username: string }) {
  const text = `Kept recovery codes for ${username}\nEach code works once.\n\n${codes.join("\n")}\n`;

  function save() {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    link.download = `kept-recovery-codes-${username}.txt`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
  }

  return (
    <>
      <ol className="recovery-codes">
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ol>
      <div className="card-actions">
        <button type="button" className="btn" onClick={() => void copy(text, "Codes")}>
          Copy codes
        </button>
        {!isNative && (
          <button type="button" className="btn" onClick={save}>
            Save as a file
          </button>
        )}
      </div>
    </>
  );
}

/** Shown once, right after an account is created. */
export function FreshCodesDialog() {
  const codes = useStore((s) => s.freshCodes);
  const username = useStore((s) => s.session?.username ?? "");
  if (!codes) return null;
  return <FreshCodes codes={codes} username={username} />;
}

function FreshCodes({ codes, username }: { codes: string[]; username: string }) {
  const [saved, setSaved] = useState(false);
  const close = () => setState({ freshCodes: null });
  useBackClose(() => saved && close());
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label="Your recovery codes">
      <div className="dialog recovery-dialog">
        <h2>Keep these somewhere safe</h2>
        <p className="hint">
          If you ever forget your password, one of these codes lets you set a new one. Kept has no email or phone number
          for you, so these are the only way back in. Each code works once.
        </p>
        <CodeList codes={codes} username={username} />
        <label className="check">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
          <span>I saved my codes</span>
        </label>
        <div className="card-actions">
          <button className="btn btn-primary" disabled={!saved} onClick={close}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

/** Profile, Account: how many codes are left, and a way to make new ones. */
export function RecoverySection() {
  const username = useStore((s) => s.session?.username ?? "");
  const [left, setLeft] = useState<number | null>(null);
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.recoveryStatus().then(
      (s) => setLeft(s.left),
      () => setLeft(null),
    );
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      // Made on this device: each code also unlocks a copy of your key.
      const codes = await newRecoveryCodes(password);
      setCodes(codes);
      setLeft(codes.length);
      setOpen(false);
      setPassword("");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <h3 className="section-title">Recovery codes</h3>
      {codes ? (
        <>
          <p className="hint">Your new codes. The old ones no longer work. They will not be shown again.</p>
          <CodeList codes={codes} username={username} />
          <div className="card-actions">
            <button className="btn btn-quiet" onClick={() => setCodes(null)}>
              I saved them
            </button>
          </div>
        </>
      ) : (
        <>
          <p className={left === 0 ? "notice" : "hint"}>
            {left === null
              ? "Checking..."
              : left === 0
                ? "You have no recovery codes. If you forget your password, there is no way back in. Make some now."
                : `${left} unused ${left === 1 ? "code" : "codes"} left. A code lets you set a new password if you forget yours.`}
          </p>
          {open ? (
            <form className="stack" onSubmit={submit}>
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
                <button className="btn btn-primary" disabled={busy || !password}>
                  {busy ? "One moment" : "Make new codes"}
                </button>
                <button type="button" className="btn btn-quiet" onClick={() => setOpen(false)}>
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <div className="card-actions">
              <button className="btn" onClick={() => setOpen(true)}>
                {left ? "Make new codes" : "Make recovery codes"}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

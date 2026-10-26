import { useEffect, useState } from "react";
import { approveComputer } from "../account";
import { errorText, toast } from "../actions";
import { api } from "../api";
import { useBackClose } from "../back";
import { setState, useStore } from "../store";

/** The phone's side: "Sign in on this computer?" for a scanned or typed code. */
export function LinkApproveDialog() {
  const code = useStore((s) => s.linkCode);
  const signedIn = useStore((s) => !!s.session);
  if (!code || !signedIn) return null;
  return <LinkApprove key={code} code={code} />;
}

function LinkApprove({ code }: { code: string }) {
  const [device, setDevice] = useState<string | null>(null);
  const [computerKey, setComputerKey] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const close = () => setState({ linkCode: null });
  useBackClose(close);

  useEffect(() => {
    api.linkPeek(code).then(
      (r) => {
        setDevice(r.device);
        setComputerKey(r.public_key);
      },
      (e) => setError(errorText(e)),
    );
  }, [code]);

  async function answer(yes: boolean) {
    setBusy(true);
    try {
      if (yes) {
        // Checks the computer's key against the code, then locks this account's key for it.
        await approveComputer(code, computerKey);
        toast("Signed in on the computer.");
      } else {
        await api.linkDecline(code).catch(() => {});
      }
      close();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label="Sign in on a computer">
      <div className="dialog link-dialog">
        <h2>Sign in on this computer?</h2>
        {error ? (
          <>
            <p className="error">{error}</p>
            <div className="card-actions">
              <button className="btn" onClick={close}>
                Close
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="link-device">{device ?? "Checking..."}</p>
            <p className="hint">
              Only say yes if you are signing in yourself, right now. Whoever is at that computer will see your chats.
              You can sign it out any time from Profile, Account, Devices.
            </p>
            <div className="card-actions">
              <button className="btn btn-primary" disabled={!device || busy} onClick={() => void answer(true)}>
                Yes, sign it in
              </button>
              <button className="btn btn-quiet" disabled={busy} onClick={() => void answer(false)}>
                No
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

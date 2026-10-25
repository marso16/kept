import { useEffect, useState } from "react";
import { acceptInvite, dismissInvite, errorText } from "../actions";
import { api } from "../api";
import { useStore } from "../store";
import { Avatar } from "./Avatar";
import { CloseIcon } from "./Icons";
import { useBackClose } from "../back";

/** Shown after opening someone's /add/<code> link while signed in. */
export function InviteDialog({ code }: { code: string }) {
  useBackClose(dismissInvite);
  const [owner, setOwner] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const me = useStore((s) => s.session?.username);

  useEffect(() => {
    api
      .invite(code)
      .then((preview) => setOwner(preview.username))
      .catch((e) => setError(errorText(e)));
  }, [code]);

  const own = owner !== null && owner === me;

  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-labelledby="invite-title">
      <div className="dialog">
        <button className="icon-btn dialog-close" onClick={dismissInvite} aria-label="Close">
          <CloseIcon />
        </button>
        <p className="eyebrow">Invite link</p>
        {error ? (
          <>
            <h2 id="invite-title">This link does not work</h2>
            <p className="hint">{error}</p>
          </>
        ) : !owner ? (
          <h2 id="invite-title">Checking the link</h2>
        ) : own ? (
          <>
            <h2 id="invite-title">This is your own link</h2>
            <p className="hint">Share it with people you want to talk to.</p>
          </>
        ) : (
          <>
            <div className="invite-who">
              <Avatar name={owner} size={48} />
              <h2 id="invite-title">{owner} invited you</h2>
            </div>
            <p className="hint">Accept to become contacts and start chatting.</p>
            <div className="card-actions">
              <button
                className="btn btn-primary"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await acceptInvite(code);
                  } catch (e) {
                    setError(errorText(e));
                    setBusy(false);
                  }
                }}
              >
                Accept and chat
              </button>
              <button className="btn" onClick={dismissInvite}>
                Not now
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

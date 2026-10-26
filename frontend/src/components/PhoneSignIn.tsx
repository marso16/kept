import { useEffect, useState } from "react";
import { finishComputerSignIn, startComputerSignIn } from "../account";
import { errorText, signInWith } from "../actions";
import { ApiError, api } from "../api";
import { publicUrl } from "../platform";
import type { LinkStart } from "../types";
import { QrCode } from "./QrCode";

/** "K7WQM3NP" as "K7WQ-M3NP", easier to read off a screen. */
const spaced = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

/**
 * The computer's side of signing in with the phone: a QR code and the same
 * code as text, while it asks the server every couple of seconds whether the
 * phone said yes.
 */
export function PhoneSignIn({ onCancel }: { onCancel: () => void }) {
  const [link, setLink] = useState<LinkStart | null>(null);
  const [state, setStatus] = useState<"waiting" | "expired" | "declined" | "error">("waiting");
  const [error, setError] = useState("");
  const [round, setRound] = useState(0);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setLink(null);
    setStatus("waiting");
    // A one-time key pair: the phone locks the account's key for it.
    startComputerSignIn().then(
      ({ start, once }) => {
        if (!live) return;
        setLink(start);
        const until = Date.now() + start.expires_in * 1000;
        const ask = async () => {
          if (!live) return;
          if (Date.now() > until) return setStatus("expired");
          try {
            const res = await api.linkPoll(start.code, start.secret);
            if (!live) return;
            if (res) return signInWith(await finishComputerSignIn(res, once));
          } catch (e) {
            if (!live) return;
            // Gone: declined on the phone (or expired early).
            if (e instanceof ApiError && e.status === 410) return setStatus("declined");
          }
          timer = setTimeout(ask, 2000);
        };
        timer = setTimeout(ask, 2000);
      },
      (e) => {
        if (!live) return;
        setError(errorText(e));
        setStatus("error");
      },
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [round]);

  return (
    <div className="phone-signin">
      <h2>Sign in with your phone</h2>
      {state === "waiting" && (
        <>
          <ol className="phone-steps">
            <li>Open your phone's camera and point it at this code. It opens Kept.</li>
            <li>Or in Kept on your phone, go to Profile, Account, and type the code below.</li>
            <li>Say yes on your phone. This page signs in by itself.</li>
          </ol>
          <div className="phone-code">
            {link ? <QrCode text={publicUrl(`/link/${link.code}`)} size={196} /> : <div className="qr-placeholder" />}
            <p className="phone-code-text" aria-label="Code to type">
              {link ? spaced(link.code) : "...."}
            </p>
          </div>
        </>
      )}
      {state !== "waiting" && (
        <div className="phone-ended">
          <p className="hint">
            {state === "expired"
              ? "That code expired. Codes last three minutes."
              : state === "declined"
                ? "The phone said no, or the code stopped working."
                : error}
          </p>
          <button type="button" className="btn btn-primary" onClick={() => setRound((n) => n + 1)}>
            Get a new code
          </button>
        </div>
      )}
      <button type="button" className="auth-link" onClick={onCancel}>
        Sign in with a password instead
      </button>
    </div>
  );
}

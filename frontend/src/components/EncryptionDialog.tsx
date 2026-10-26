import { useEffect, useState } from "react";
import { errorText } from "../actions";
import { api } from "../api";
import { useBackClose } from "../back";
import { safetyNumber } from "../crypto";
import { myKeys, notePeerKeys } from "../keys";
import type { Conversation } from "../types";
import { CloseIcon } from "./Icons";

interface Row {
  username: string;
  number: string[] | null;
}

/**
 * How this chat is protected, and each person's safety number: the same on
 * both phones when nobody is in between. Compare them in person (or on a call).
 */
export function EncryptionDialog({ convo, onClose }: { convo: Conversation; onClose: () => void }) {
  useBackClose(onClose);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    (async () => {
      const mine = myKeys();
      const members = await api.memberKeys(convo.id);
      await notePeerKeys(members);
      const others = members.filter((m) => m.username !== mine.username);
      const out = await Promise.all(
        others.map(async (m) => ({
          username: m.username,
          number: m.public_key
            ? await safetyNumber({ name: mine.username, key: mine.publicKey }, { name: m.username, key: m.public_key })
            : null,
        })),
      );
      if (live) setRows(out);
    })().catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [convo.id]);

  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Encryption"
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="dialog encryption-dialog">
        <button className="icon-btn dialog-close" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
        <h2>End-to-end encrypted</h2>
        <p className="hint">
          Messages, photos, files, voice messages, places and polls in this chat are locked on your device and opened
          only on the devices of the people in it. Kept's server cannot read them.
        </p>
        <h3 className="section-title">Safety numbers</h3>
        <p className="hint">
          If a number below matches the one on their phone (chat menu, Encryption), nobody is in between. Compare them
          together, or read them out on a call.
        </p>
        {error && <p className="error">{error}</p>}
        {!rows && !error && <p className="hint">Working it out...</p>}
        {rows?.map((r) => (
          <div key={r.username} className="safety">
            <p className="safety-name">{r.username}</p>
            {r.number ? (
              <p className="safety-number" aria-label={`Safety number with ${r.username}`}>
                {r.number.map((g, i) => (
                  <span key={i}>{g}</span>
                ))}
              </p>
            ) : (
              <p className="hint">{r.username} has not opened the updated Kept yet.</p>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

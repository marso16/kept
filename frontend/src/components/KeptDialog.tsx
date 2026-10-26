import { useEffect, useState } from "react";
import { EmptyState } from "./EmptyState";
import { errorText, openMessage, setFade, setKept } from "../actions";
import { api } from "../api";
import { listTime } from "../format";
import { chatOf, useStore } from "../store";
import { type Conversation, FADE_CHOICES, type Message } from "../types";
import { voiceTime } from "../voice";
import { CloseIcon } from "./Icons";
import { useBackClose } from "../back";

function preview(m: Message): string {
  if (m.body) return m.body;
  if (m.location) return m.location.live_until ? "Live location" : "Location";
  const voice = m.attachments.length === 1 && m.attachments[0].voice;
  if (voice) return `Voice message ${voiceTime(voice.duration_ms)}`;
  if (m.attachments.length) return m.attachments.every((a) => a.has_thumb) ? "Photo" : "File";
  return "";
}

/** The chat's Kept shelf, and whether new messages fade. */
export function KeptDialog({ convo, onClose }: { convo: Conversation; onClose: () => void }) {
  useBackClose(onClose);
  const me = useStore((s) => s.session?.username);
  // Keeps and unkeeps made in the chat while this is open show up here too.
  const live = useStore((s) => chatOf(s, convo.id).messages);
  const [kept, setKeptList] = useState<Message[] | null>(null);
  const [error, setError] = useState("");
  const role = convo.members.find((m) => m.username === me)?.role;
  const canChange = convo.kind === "direct" || role === "owner";

  useEffect(() => {
    api.kept(convo.id).then(setKeptList, (e) => setError(errorText(e)));
  }, [convo.id]);

  useEffect(() => {
    setKeptList((list) => {
      if (!list) return list;
      const byId = new Map(live.map((m) => [m.id, m]));
      const updated = list.map((m) => byId.get(m.id) ?? m).filter((m) => m.kept);
      const added = live.filter((m) => m.kept && !list.some((k) => k.id === m.id));
      return [...added, ...updated];
    });
  }, [live]);

  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Kept messages"
      onClick={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => e.key === "Escape" && onClose()}
    >
      <div className="dialog dialog-wide dialog-form">
        <button type="button" className="icon-btn dialog-close" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
        <p className="eyebrow">Keep or fade</p>
        <h2>Kept shelf</h2>

        <fieldset className="reasons">
          <legend className="field-label">New messages in this chat</legend>
          <label className="check radio">
            <input
              type="radio"
              name="fade"
              checked={!convo.fade_after_secs}
              disabled={!canChange}
              onChange={() => void setFade(convo.id, null)}
            />
            <span>Stay until deleted</span>
          </label>
          {FADE_CHOICES.map((c) => (
            <label key={c.seconds} className="check radio">
              <input
                type="radio"
                name="fade"
                checked={convo.fade_after_secs === c.seconds}
                disabled={!canChange}
                onChange={() => void setFade(convo.id, c.seconds)}
              />
              <span>Fade after {c.label}</span>
            </label>
          ))}
        </fieldset>
        <p className="hint">
          {canChange
            ? "Changes apply to messages sent from now on; earlier ones keep their own timer. Everyone in the chat sees the setting."
            : "Only the group owner can change this."}{" "}
          Faded messages are deleted for everyone, files included. Kept ones never fade, but anyone here can still copy
          what they see.
        </p>

        <h3 className="section-title">
          Kept <span className="section-count">{kept?.length ?? ""}</span>
        </h3>
        {error && <p className="error">{error}</p>}
        {kept && kept.length === 0 && (
          <EmptyState art="kept" title="Nothing kept yet" compact>
            Open a message's menu and choose Keep. Kept messages wait here, even when the rest of the chat fades.
          </EmptyState>
        )}
        {kept && kept.length > 0 && (
          <ul className="list kept-list">
            {kept.map((m) => (
              <li key={m.id} className="kept-item">
                <button
                  className="kept-open"
                  onClick={() => {
                    onClose();
                    void openMessage(convo.id, m.id);
                  }}
                  title="Show in the chat"
                >
                  <span className="kept-meta">
                    {m.from === me ? "You" : m.from}, {listTime(m.sent_at)}
                    {m.kept_by ? ` · kept by ${m.kept_by === me ? "you" : m.kept_by}` : ""}
                  </span>
                  <span className="kept-text">{preview(m)}</span>
                </button>
                <button
                  className="btn btn-quiet btn-small"
                  onClick={() => {
                    // The message may not be loaded in the chat, so drop it here too.
                    setKeptList((list) => list && list.filter((k) => k.id !== m.id));
                    void setKept(m, false);
                  }}
                >
                  Unkeep
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

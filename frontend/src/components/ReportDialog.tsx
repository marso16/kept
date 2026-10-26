import { type FormEvent, useState } from "react";
import { errorText, refreshContacts, toast } from "../actions";
import { api } from "../api";
import { REPORT_REASONS, type Message, type ReportReason } from "../types";
import { CloseIcon } from "./Icons";
import { useBackClose } from "../back";

export type ReportTarget = { username: string; message?: Message };

/** Report a message or a person to the moderators, optionally blocking them. */
export function ReportDialog({ target, onClose }: { target: ReportTarget; onClose: () => void }) {
  useBackClose(onClose);
  const [reason, setReason] = useState<ReportReason | null>(null);
  const [note, setNote] = useState("");
  const [block, setBlock] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const message = target.message;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!reason) return;
    setBusy(true);
    setError("");
    try {
      await api.report({
        // Messages are sealed: the moderators get the text as this device opened it.
        ...(message ? { message_id: message.id, quoted: message.body } : { username: target.username }),
        reason,
        note,
        block,
      });
      if (block) await refreshContacts();
      onClose();
      toast(block ? `Report sent and ${target.username} blocked.` : "Report sent. Thank you.");
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Report"
      onClick={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => e.key === "Escape" && onClose()}
    >
      <form className="dialog dialog-wide dialog-form" onSubmit={submit}>
        <button type="button" className="icon-btn dialog-close" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
        <p className="eyebrow">Report</p>
        <h2>{message ? `A message from ${target.username}` : target.username}</h2>
        {message && (
          <blockquote className="report-quote">
            {message.body || (message.attachments.length ? `${message.attachments.length} file(s)` : "")}
          </blockquote>
        )}
        <fieldset className="reasons">
          <legend className="field-label">What is wrong?</legend>
          {REPORT_REASONS.map((r) => (
            <label key={r.value} className="check radio">
              <input type="radio" name="reason" checked={reason === r.value} onChange={() => setReason(r.value)} />
              <span>{r.label}</span>
            </label>
          ))}
        </fieldset>
        <label className="field">
          <span className="field-label">Anything else the moderators should know (optional)</span>
          <textarea className="input" rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
        <label className="check">
          <input type="checkbox" checked={block} onChange={(e) => setBlock(e.target.checked)} />
          <span>Also block {target.username}</span>
        </label>
        <p className="hint">
          {message
            ? "The moderators see this message (its text goes from this device, since messages are end-to-end encrypted), your reason and your note. Nothing else from your chat is shared."
            : "The moderators see who you reported, your reason and your note. None of your messages are shared."}{" "}
          {target.username} is not told.
        </p>
        <p className="error">{error}</p>
        <div className="card-actions">
          <button className="btn btn-primary" disabled={!reason || busy}>
            Send report
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}

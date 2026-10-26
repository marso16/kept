import { type FormEvent, type ReactNode, useState } from "react";
import { EmptyState } from "./EmptyState";
import { addContact, contactAction, copy, errorText, openDirect } from "../actions";
import { useStore } from "../store";
import { type ContactEntry, MAX_NOTE_CHARS } from "../types";
import { BoundariesDialog } from "./BoundariesDialog";
import { ConfirmButton } from "./ConfirmButton";
import { ReportDialog } from "./ReportDialog";
import { AvatarButton } from "./AvatarButton";

export function ContactsPanel() {
  const contacts = useStore((s) => s.contacts);
  const profile = useStore((s) => s.profile);
  const [handle, setHandle] = useState("");
  const [note, setNote] = useState("");
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [reporting, setReporting] = useState<string | null>(null);
  const [settingsFor, setSettingsFor] = useState<string | null>(null);
  const isLink = /\/add\//.test(handle);
  const settingsEntry = contacts.contacts.find((c) => c.username === settingsFor);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!handle.trim()) return;
    setBusy(true);
    try {
      setResult({ ok: true, text: await addContact(handle, isLink ? "" : note) });
      setHandle("");
      setNote("");
    } catch (err) {
      setResult({ ok: false, text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  const nothing =
    !contacts.contacts.length && !contacts.incoming.length && !contacts.outgoing.length && !contacts.blocked.length;

  return (
    <>
      <header className="panel-head">
        <p className="eyebrow">People</p>
        <h2>Contacts</h2>
      </header>

      <form className="add-form" onSubmit={submit}>
        <label className="field-label" htmlFor="add-handle">
          Add someone
        </label>
        <div className="input-row">
          <input
            id="add-handle"
            className="input mono"
            placeholder="name.1234 or link"
            value={handle}
            onChange={(e) => setHandle(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
          <button className="btn btn-primary" disabled={busy || !handle.trim()}>
            Send
          </button>
        </div>
        {handle.trim() && !isLink && (
          <input
            className="input"
            placeholder="Add a note so they know who you are (optional)"
            aria-label="Note"
            maxLength={MAX_NOTE_CHARS}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        )}
        {result && <p className={result.ok ? "hint" : "error"}>{result.text}</p>}
      </form>

      <div className="list-scroll">
        {nothing && (
          <EmptyState
            art="contacts"
            title="No one here yet"
            actions={
              profile && (
                <button className="btn" onClick={() => void copy(profile.handle, "Handle")}>
                  Copy my handle
                </button>
              )
            }
          >
            Kept has no public directory, so people can only find you by your handle or a link you share. Send yours to
            a friend, or add theirs above.
          </EmptyState>
        )}

        <Section title="Requests for you" entries={contacts.incoming}>
          {(c) => (
            <>
              <button className="btn btn-primary btn-small" onClick={() => contactAction("accept", c.username)}>
                Accept
              </button>
              <button className="btn btn-small" onClick={() => contactAction("decline", c.username)}>
                Decline
              </button>
              <button className="btn btn-quiet btn-small" onClick={() => setReporting(c.username)}>
                Report
              </button>
            </>
          )}
        </Section>

        <Section title="Contacts" entries={contacts.contacts} onOpen={openDirect}>
          {(c) => (
            <>
              <button className="btn btn-quiet btn-small" onClick={() => setSettingsFor(c.username)}>
                Settings
              </button>
              <ConfirmButton
                className="btn btn-quiet btn-small"
                label="Remove"
                confirmLabel="Remove and delete your chat?"
                onConfirm={() => contactAction("remove", c.username)}
              />
            </>
          )}
        </Section>

        <Section title="Waiting for an answer" entries={contacts.outgoing}>
          {(c) => (
            <button className="btn btn-quiet btn-small" onClick={() => contactAction("remove", c.username)}>
              Cancel
            </button>
          )}
        </Section>

        <Section title="Blocked" entries={contacts.blocked}>
          {(c) => (
            <button className="btn btn-quiet btn-small" onClick={() => contactAction("unblock", c.username)}>
              Unblock
            </button>
          )}
        </Section>
      </div>
      {reporting && <ReportDialog target={{ username: reporting }} onClose={() => setReporting(null)} />}
      {settingsEntry && <BoundariesDialog entry={settingsEntry} onClose={() => setSettingsFor(null)} />}
    </>
  );
}

function Section({
  title,
  entries,
  onOpen,
  children,
}: {
  title: string;
  entries: ContactEntry[];
  onOpen?: (username: string) => void;
  children: (entry: ContactEntry) => ReactNode;
}) {
  if (!entries.length) return null;
  return (
    <section className="section">
      <h3 className="section-title">
        {title} <span className="section-count">{entries.length}</span>
      </h3>
      <ul className="list">
        {entries.map((c) => (
          <li key={c.username} className="contact">
            <AvatarButton name={c.username} size={36} />
            {onOpen ? (
              <button className="contact-name" onClick={() => onOpen(c.username)} title={`Chat with ${c.username}`}>
                {c.username}
                {c.presence?.online && <span className="online-dot" title="Online" />}
                {c.boundaries && !c.boundaries.groups && <span className="tag">No groups</span>}
                {c.boundaries && !c.boundaries.status && <span className="tag">Status hidden</span>}
              </button>
            ) : (
              <span className="contact-name">{c.username}</span>
            )}
            <span className="contact-actions">{children(c)}</span>
            {c.note && <p className="contact-note">{c.note}</p>}
          </li>
        ))}
      </ul>
    </section>
  );
}

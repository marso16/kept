import { useEffect, useState } from "react";
import { copy, errorText, newInvite, toast } from "../actions";
import { api } from "../api";
import { timeLeft } from "../format";
import { useStore } from "../store";
import type { InviteLink } from "../types";
import { ConfirmButton } from "./ConfirmButton";
import { publicUrl } from "../platform";

const DURATIONS = [
  { hours: 1, label: "1 hour" },
  { hours: 24, label: "24 hours" },
  { hours: 24 * 7, label: "7 days" },
  { hours: 24 * 30, label: "30 days" },
];

const linkFor = (code: string) => publicUrl(`/add/${code}`);

function describe(link: InviteLink): string {
  const who =
    link.max_uses === 1
      ? "One person"
      : link.max_uses
        ? `${link.max_uses - link.uses} of ${link.max_uses} people left`
        : `Anyone, used ${link.uses} time${link.uses === 1 ? "" : "s"}`;
  return link.expires_at ? `${who}, ${timeLeft(link.expires_at)}` : `${who}, until revoked`;
}

/** The permanent invite link, plus extra links for one person or for a while. */
export function InviteCard() {
  const profile = useStore((s) => s.profile);
  const permanent = profile ? linkFor(profile.invite_code) : "";
  const [links, setLinks] = useState<InviteLink[]>([]);
  const [once, setOnce] = useState(true);
  const [hours, setHours] = useState<number | null>(24);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.invites().then(setLinks, (e) => toast(errorText(e)));
  }, []);

  async function create() {
    setBusy(true);
    try {
      const link = await api.createInvite(once ? 1 : null, hours);
      setLinks((all) => [link, ...all]);
      await copy(linkFor(link.code), "Link");
    } catch (e) {
      toast(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(code: string) {
    try {
      await api.revokeInvite(code);
      setLinks((all) => all.filter((l) => l.code !== code));
    } catch (e) {
      toast(errorText(e));
    }
  }

  return (
    <section className="card">
      <h3 className="section-title">Invite link</h3>
      <p className="mono-line">{permanent || "..."}</p>
      <p className="hint">
        Anyone who opens this link becomes your contact right away, no request needed. Replace it if it spreads too far.
      </p>
      <div className="card-actions">
        <button className="btn" disabled={!permanent} onClick={() => copy(permanent, "Link")}>
          Copy link
        </button>
        <ConfirmButton label="Replace link" confirmLabel="Old link stops working" onConfirm={newInvite} />
      </div>

      <h4 className="calm-sub">Limited link</h4>
      <p className="hint">For sharing somewhere you cannot take a link back. It stops working on its own.</p>
      <div className="time-row">
        <label className="field-inline">
          <span className="field-label">Who</span>
          <select className="input" value={once ? "once" : "any"} onChange={(e) => setOnce(e.target.value === "once")}>
            <option value="once">One person</option>
            <option value="any">Anyone with it</option>
          </select>
        </label>
        <label className="field-inline">
          <span className="field-label">Works for</span>
          <select
            className="input"
            value={hours ?? "forever"}
            onChange={(e) => setHours(e.target.value === "forever" ? null : Number(e.target.value))}
          >
            {DURATIONS.map((d) => (
              <option key={d.hours} value={d.hours}>
                {d.label}
              </option>
            ))}
            <option value="forever">Until revoked</option>
          </select>
        </label>
      </div>
      <div className="card-actions">
        <button className="btn btn-primary" disabled={busy || (!once && hours === null)} onClick={create}>
          Create and copy
        </button>
      </div>
      {!once && hours === null && (
        <p className="hint">Pick one person or a time limit; otherwise use the link above.</p>
      )}

      {links.length > 0 && (
        <ul className="list">
          {links.map((l) => (
            <li key={l.code} className="contact invite-row">
              <span className="invite-info">
                <span className="mono">{l.code}</span>
                <span className="hint">{describe(l)}</span>
              </span>
              <span className="contact-actions">
                <button className="btn btn-small" onClick={() => copy(linkFor(l.code), "Link")}>
                  Copy
                </button>
                <button className="btn btn-quiet btn-small" onClick={() => revoke(l.code)}>
                  Revoke
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

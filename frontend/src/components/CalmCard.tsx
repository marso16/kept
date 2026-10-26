import { useEffect, useState } from "react";
import { setQuiet } from "../feedback";
import { errorText, toast } from "../actions";
import { api } from "../api";
import { clock } from "../format";
import { useStore } from "../store";
import type { CalmSettings } from "../types";

const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** Minutes from now until the next local "HH:MM". */
function minutesUntil(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  const now = new Date();
  const target = new Date(now);
  target.setHours(h, m, 0, 0);
  if (target <= now) target.setDate(target.getDate() + 1);
  return Math.max(1, Math.round((target.getTime() - now.getTime()) / 60_000));
}

/** Calm mode: pause notifications, quiet hours, and who may still break through. */
export function CalmCard() {
  const contacts = useStore((s) => s.contacts.contacts);
  const [calm, setCalm] = useState<CalmSettings | null>(null);
  const [start, setStart] = useState("22:00");
  const [end, setEnd] = useState("07:00");
  const [adding, setAdding] = useState("");
  const [digestTime, setDigestTime] = useState("18:00");

  useEffect(() => {
    api.calm().then(
      (c) => {
        setCalm(c);
        setQuiet(c.quiet_now);
        setStart(c.quiet_start);
        setEnd(c.quiet_end);
        setDigestTime(c.digest_time || "18:00");
      },
      (e) => toast(errorText(e)),
    );
  }, []);

  async function run(change: () => Promise<CalmSettings>, done?: string) {
    try {
      const next = await change();
      setCalm(next);
      setQuiet(next.quiet_now);
      setStart(next.quiet_start);
      setEnd(next.quiet_end);
      if (done) toast(done);
    } catch (e) {
      toast(errorText(e));
    }
  }

  if (!calm) {
    return (
      <section className="card">
        <h3 className="section-title">Calm</h3>
        <p className="hint">Loading...</p>
      </section>
    );
  }

  const saveHours = (enabled: boolean) =>
    run(
      () => api.setQuietHours({ enabled, start, end, timezone: browserZone() }),
      enabled ? `Quiet every day from ${start} to ${end}` : "Quiet hours turned off",
    );
  const morning = calm.quiet_enabled ? calm.quiet_end : "08:00";
  const addable = contacts.filter((c) => !calm.break_through.includes(c.username));
  const hoursChanged = start !== calm.quiet_start || end !== calm.quiet_end || calm.timezone !== browserZone();

  return (
    <section className="card calm">
      <h3 className="section-title">Calm</h3>
      <p className={`calm-status${calm.quiet_now ? " is-quiet" : ""}`}>
        {calm.paused_until
          ? `Paused until ${clock(calm.paused_until)}`
          : calm.quiet_now
            ? "Quiet hours now"
            : "Notifications are on"}
      </p>
      <p className="hint">
        While it is quiet, messages still arrive but do not notify you. Afterwards you get one short summary.
      </p>
      {calm.digest_enabled && (
        <p className="hint">Daily digest on: message notifications wait for {calm.digest_time}.</p>
      )}

      <div className="card-actions">
        {calm.paused_until ? (
          <button className="btn" onClick={() => run(() => api.pause(0), "Notifications resumed")}>
            Resume now
          </button>
        ) : (
          <>
            <button className="btn" onClick={() => run(() => api.pause(60), "Paused for an hour")}>
              Pause 1 hour
            </button>
            <button
              className="btn"
              onClick={() => run(() => api.pause(minutesUntil(morning)), `Paused until ${morning}`)}
            >
              Until {morning}
            </button>
          </>
        )}
      </div>

      <h4 className="calm-sub">Quiet hours</h4>
      <div className="time-row">
        <label className="field-inline">
          <span className="field-label">From</span>
          <input className="input" type="time" value={start} onChange={(e) => setStart(e.target.value)} />
        </label>
        <label className="field-inline">
          <span className="field-label">To</span>
          <input className="input" type="time" value={end} onChange={(e) => setEnd(e.target.value)} />
        </label>
      </div>
      <p className="hint">Every day, in your time zone ({browserZone()}).</p>
      <div className="card-actions">
        {calm.quiet_enabled ? (
          <>
            <button className="btn" disabled={!hoursChanged} onClick={() => saveHours(true)}>
              Save times
            </button>
            <button className="btn btn-quiet" onClick={() => saveHours(false)}>
              Turn off
            </button>
          </>
        ) : (
          <button className="btn btn-primary" onClick={() => saveHours(true)}>
            Turn on quiet hours
          </button>
        )}
      </div>

      <h4 className="calm-sub">Daily digest</h4>
      <p className="hint">
        Instead of a notification for every message, get one summary a day. Calls, and the people below, still reach you
        right away.
      </p>
      <div className="time-row">
        <label className="field-inline">
          <span className="field-label">At</span>
          <input className="input" type="time" value={digestTime} onChange={(e) => setDigestTime(e.target.value)} />
        </label>
      </div>
      <div className="card-actions">
        {calm.digest_enabled ? (
          <>
            <button
              className="btn"
              disabled={digestTime === calm.digest_time}
              onClick={() =>
                run(() => api.setDigest(true, digestTime, browserZone()), `Digest every day at ${digestTime}`)
              }
            >
              Save time
            </button>
            <button
              className="btn btn-quiet"
              onClick={() => run(() => api.setDigest(false, digestTime, browserZone()), "Daily digest turned off")}
            >
              Turn off
            </button>
          </>
        ) : (
          <button
            className="btn btn-primary"
            onClick={() =>
              run(() => api.setDigest(true, digestTime, browserZone()), `Digest every day at ${digestTime}`)
            }
          >
            Turn on the digest
          </button>
        )}
      </div>

      <h4 className="calm-sub">Mentions</h4>
      <label className="check">
        <input
          type="checkbox"
          checked={calm.mentions_break_through}
          onChange={(e) => run(() => api.setMentionsBreakThrough(e.target.checked))}
        />
        <span>When someone @mentions me in a group, notify me even while it is quiet</span>
      </label>

      <h4 className="calm-sub">Can always reach me</h4>
      <p className="hint">These contacts still notify you while it is quiet.</p>
      {calm.break_through.length > 0 && (
        <ul className="list">
          {calm.break_through.map((name) => (
            <li key={name} className="contact">
              <span className="contact-name">{name}</span>
              <button className="btn btn-quiet btn-small" onClick={() => run(() => api.removeBreakThrough(name))}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {addable.length > 0 && (
        <form
          className="input-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (adding) void run(() => api.addBreakThrough(adding)).then(() => setAdding(""));
          }}
        >
          <select className="input" value={adding} onChange={(e) => setAdding(e.target.value)} aria-label="Contact">
            <option value="">Choose a contact</option>
            {addable.map((c) => (
              <option key={c.username} value={c.username}>
                {c.username}
              </option>
            ))}
          </select>
          <button className="btn" disabled={!adding}>
            Add
          </button>
        </form>
      )}
    </section>
  );
}

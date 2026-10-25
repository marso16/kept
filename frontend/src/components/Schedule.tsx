import { useEffect, useRef, useState } from "react";
import { cancelScheduled, rescheduleMessage, sendScheduledNow } from "../actions";
import { scheduledIn, useStore } from "../store";
import type { ScheduledMessage } from "../types";
import { ConfirmButton } from "./ConfirmButton";
import { ClockIcon } from "./Icons";
import { useBackClose } from "../back";

/** "Tue 09:00", or with the date when it is more than a few days away. */
export function whenLabel(ms: number): string {
  const days = (ms - Date.now()) / 86_400_000;
  const date = new Date(ms);
  const sameDay = date.toDateString() === new Date().toDateString();
  if (sameDay) return `today ${date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  return date.toLocaleString([], {
    weekday: "short",
    ...(days > 6 ? { day: "numeric", month: "short" } : {}),
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Local time `hour`:00 on the day `days` from today. */
function at(days: number, hour: number): number {
  const d = new Date();
  d.setDate(d.getDate() + days);
  d.setHours(hour, 0, 0, 0);
  return d.getTime();
}

function presets(): { label: string; at: number }[] {
  const now = new Date();
  const list = [{ label: "In an hour", at: Date.now() + 3_600_000 }];
  if (now.getHours() < 19) list.push({ label: "This evening", at: at(0, 20) });
  list.push({ label: "Tomorrow morning", at: at(1, 9) });
  // Next Monday, unless that is tomorrow (already offered).
  const toMonday = (8 - now.getDay()) % 7 || 7;
  if (toMonday > 1) list.push({ label: "Monday morning", at: at(toMonday, 9) });
  return list;
}

/** For the datetime-local input: "2026-10-26T09:00" in local time. */
function localInput(ms: number): string {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 16);
}

/** Choose when a message goes out. */
export function SchedulePicker({
  title,
  initial,
  onPick,
  onClose,
}: {
  title: string;
  initial?: number;
  onPick: (at: number) => void;
  onClose: () => void;
}) {
  useBackClose(onClose);
  const [custom, setCustom] = useState(localInput(initial ?? at(1, 9)));
  const box = useRef<HTMLDivElement>(null);

  // Closes on a click outside or Escape.
  useEffect(() => {
    const close = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) onClose();
    };
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", key);
    };
  }, [onClose]);

  const customAt = new Date(custom).getTime();
  const customOk = Number.isFinite(customAt) && customAt > Date.now() + 60_000;

  return (
    <div className="schedule-pop" ref={box} role="dialog" aria-label={title}>
      <p className="schedule-title">{title}</p>
      <ul className="schedule-presets">
        {presets().map((p) => (
          <li key={p.label}>
            <button type="button" className="schedule-preset" onClick={() => onPick(p.at)}>
              <span>{p.label}</span>
              <span className="schedule-when">{whenLabel(p.at)}</span>
            </button>
          </li>
        ))}
      </ul>
      <div className="schedule-custom">
        <input
          type="datetime-local"
          className="input"
          value={custom}
          min={localInput(Date.now() + 60_000)}
          onChange={(e) => setCustom(e.target.value)}
          aria-label="Pick a date and time"
        />
        <button
          type="button"
          className="btn btn-small btn-primary"
          disabled={!customOk}
          onClick={() => onPick(customAt)}
        >
          Set
        </button>
      </div>
    </div>
  );
}

/** My messages waiting to go out in this chat, above the composer. */
export function ScheduledStrip({
  conversationId,
  onEdit,
}: {
  conversationId: number;
  onEdit: (m: ScheduledMessage) => void;
}) {
  const list = useStore((s) => scheduledIn(s, conversationId));
  const [open, setOpen] = useState(false);
  const [moving, setMoving] = useState<ScheduledMessage | null>(null);
  if (!list.length) return null;
  const next = list[0];

  return (
    <div className="scheduled">
      <button className="scheduled-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <ClockIcon />
        <span>
          {list.length === 1 ? "1 message scheduled" : `${list.length} messages scheduled`}, next{" "}
          {whenLabel(next.send_at)}
        </span>
        <span className="scheduled-toggle">{open ? "Hide" : "Show"}</span>
      </button>
      {open && (
        <ul className="scheduled-list">
          {list.map((m) => (
            <li key={m.id} className="scheduled-item">
              <span className="scheduled-when">{whenLabel(m.send_at)}</span>
              <span className="scheduled-text">{m.body}</span>
              <span className="scheduled-actions">
                <button className="msg-action" onClick={() => void sendScheduledNow(conversationId, m.id)}>
                  Send now
                </button>
                <button className="msg-action" onClick={() => setMoving(m)}>
                  Change time
                </button>
                <button className="msg-action" onClick={() => onEdit(m)}>
                  Edit
                </button>
                <ConfirmButton
                  className="msg-action"
                  label="Cancel"
                  confirmLabel="Cancel it?"
                  onConfirm={() => void cancelScheduled(conversationId, m.id)}
                />
              </span>
            </li>
          ))}
        </ul>
      )}
      {moving && (
        <SchedulePicker
          title="Send it instead"
          initial={moving.send_at}
          onClose={() => setMoving(null)}
          onPick={(when) => {
            setMoving(null);
            void rescheduleMessage(conversationId, moving.id, when);
          }}
        />
      )}
    </div>
  );
}

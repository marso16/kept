import { setBoundaries } from "../actions";
import type { Boundaries, ContactEntry } from "../types";
import { CloseIcon } from "./Icons";
import { useBackClose } from "../back";

/** What one contact may do: add you to groups, see when you are online. Saved on every change. */
export function BoundariesDialog({ entry, onClose }: { entry: ContactEntry; onClose: () => void }) {
  useBackClose(onClose);
  const current: Boundaries = entry.boundaries ?? { groups: true, status: true };
  const name = entry.username;
  const change = (next: Partial<Boundaries>) => void setBoundaries(name, { ...current, ...next });

  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`Settings for ${name}`}
      onClick={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => e.key === "Escape" && onClose()}
    >
      <div className="dialog dialog-form">
        <button type="button" className="icon-btn dialog-close" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
        <p className="eyebrow">Boundaries</p>
        <h2>{name}</h2>
        <label className="check">
          <input type="checkbox" checked={current.groups} onChange={(e) => change({ groups: e.target.checked })} />
          <span>Can add me to groups</span>
        </label>
        <p className="hint">
          When off and {name} tries, they are told you prefer not to be added. Other contacts can still add you.
        </p>
        <label className="check">
          <input type="checkbox" checked={current.status} onChange={(e) => change({ status: e.target.checked })} />
          <span>Can see when I am online</span>
        </label>
        <p className="hint">
          When off, neither of you sees the other's online status or last seen, even if you share it with everyone else.{" "}
          {name} is not told.
        </p>
        <div className="card-actions">
          <button type="button" className="btn" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

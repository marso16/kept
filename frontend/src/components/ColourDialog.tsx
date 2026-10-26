import { setChatColor } from "../actions";
import { useBackClose } from "../back";
import { PALETTE, type PaletteName } from "../format";
import type { Conversation } from "../types";
import { CloseIcon } from "./Icons";

const NAMES: Record<PaletteName, string> = {
  coral: "Coral",
  teal: "Teal",
  moss: "Moss",
  ochre: "Ochre",
  clay: "Clay",
  olive: "Olive",
  rose: "Rose",
  slate: "Slate",
};

/** My colour for this chat: only my devices see it. */
export function ColourDialog({
  convo,
  current,
  onClose,
}: {
  convo: Conversation;
  current: string;
  onClose: () => void;
}) {
  useBackClose(onClose);
  const picked = convo.color ?? null;
  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Chat colour"
      onClick={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => e.key === "Escape" && onClose()}
    >
      <div className="dialog chat-tinted colour-dialog" style={{ ["--chat" as string]: current }}>
        <button className="icon-btn dialog-close" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
        <h2>Chat colour</h2>
        <div className="colour-preview" aria-hidden="true">
          <span className="colour-their">Saturday still on?</span>
          <span className="colour-mine">Yes! Table for 8</span>
        </div>
        <div className="colour-grid" role="radiogroup" aria-label="Colours">
          {(Object.keys(PALETTE) as PaletteName[]).map((name) => (
            <button
              key={name}
              role="radio"
              aria-checked={picked === name}
              className="colour-swatch"
              style={{ background: PALETTE[name] }}
              onClick={() => void setChatColor(convo.id, name)}
              aria-label={NAMES[name]}
              title={NAMES[name]}
            />
          ))}
        </div>
        <button
          className={`btn btn-small${picked === null ? " is-armed" : ""}`}
          onClick={() => void setChatColor(convo.id, null)}
        >
          Automatic, from the name
        </button>
        <p className="hint">Only your own devices see this colour.</p>
      </div>
    </div>
  );
}

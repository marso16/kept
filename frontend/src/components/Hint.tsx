import type { ReactNode } from "react";
import { useHint } from "../hints";

/** A small dismissible tip, shown once per device. */
export function Hint({ id, children }: { id: string; children: ReactNode }) {
  const [show, dismiss] = useHint(id);
  if (!show) return null;
  return (
    <div className="hint-tip" role="note">
      <span className="hint-tip-mark" aria-hidden="true">
        ✦
      </span>
      <p>{children}</p>
      <button className="btn btn-small" onClick={dismiss}>
        Got it
      </button>
    </div>
  );
}

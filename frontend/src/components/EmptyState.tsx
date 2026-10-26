import type { ReactNode } from "react";

export type Art = "chats" | "contacts" | "kept" | "pick" | "search";

/**
 * Small flat drawings for empty screens, in the app's own colours (so they
 * follow light and dark): a soft round backdrop with one or two shapes.
 */
export function Illustration({ art, size = 132 }: { art: Art; size?: number }) {
  return (
    <svg className="art" width={size} height={size} viewBox="0 0 120 120" aria-hidden="true">
      <circle cx="60" cy="60" r="54" className="art-back" />
      {art === "chats" && (
        <>
          {/* Two bubbles talking. */}
          <path
            d="M22 38a12 12 0 0 1 12-12h34a12 12 0 0 1 12 12v14a12 12 0 0 1-12 12H40l-10 8v-8.6A12 12 0 0 1 22 52z"
            className="art-card"
          />
          <rect x="33" y="38" width="30" height="5" rx="2.5" className="art-line" />
          <rect x="33" y="48" width="20" height="5" rx="2.5" className="art-line" />
          <path
            d="M98 66a12 12 0 0 0-12-12H58a12 12 0 0 0-12 12v12a12 12 0 0 0 12 12h22l10 8v-8.6A12 12 0 0 0 98 78z"
            className="art-accent"
          />
          <circle cx="62" cy="72" r="3.2" className="art-dot" />
          <circle cx="72" cy="72" r="3.2" className="art-dot" />
          <circle cx="82" cy="72" r="3.2" className="art-dot" />
        </>
      )}
      {art === "contacts" && (
        <>
          {/* Two people side by side, one waving. */}
          <circle cx="44" cy="46" r="11" className="art-card" />
          <path d="M24 86c0-12 9-21 20-21s20 9 20 21z" className="art-card" />
          <circle cx="76" cy="50" r="11" className="art-accent" />
          <path d="M56 90c0-12 9-21 20-21s20 9 20 21z" className="art-accent" />
          <path d="M94 30c3 2 5 5 5 9M99 26c4 3 7 8 7 13" className="art-stroke" />
        </>
      )}
      {art === "kept" && (
        <>
          {/* A bookmark with a little shine. */}
          <path
            d="M42 24h36a4 4 0 0 1 4 4v62a2 2 0 0 1-3.2 1.6L60 78 41.2 91.6A2 2 0 0 1 38 90V28a4 4 0 0 1 4-4z"
            className="art-accent"
          />
          <path d="M60 40l3.5 7.2 7.9 1.1-5.7 5.6 1.3 7.9L60 58l-7 3.8 1.3-7.9-5.7-5.6 7.9-1.1z" className="art-dot" />
          <path d="M92 26v10M87 31h10M28 70v8M24 74h8" className="art-stroke" />
        </>
      )}
      {art === "pick" && (
        <>
          {/* An open bubble with a heart. */}
          <path
            d="M30 34a14 14 0 0 1 14-14h32a14 14 0 0 1 14 14v22a14 14 0 0 1-14 14H52l-12 10v-10.4A14 14 0 0 1 30 56z"
            className="art-accent"
          />
          <path d="M60 58s-12-7-12-15a6.5 6.5 0 0 1 12-3.4A6.5 6.5 0 0 1 72 43c0 8-12 15-12 15z" className="art-dot" />
          <path d="M88 84v8M84 88h8M30 88v6M27 91h6" className="art-stroke" />
        </>
      )}
      {art === "search" && (
        <>
          <circle cx="54" cy="52" r="20" className="art-card" />
          <circle cx="54" cy="52" r="20" className="art-ring" />
          <path d="M69 67l18 18" className="art-handle" />
        </>
      )}
    </svg>
  );
}

/** A drawing, a friendly line and what to do next. */
export function EmptyState({
  art,
  title,
  children,
  actions,
  compact = false,
}: {
  art: Art;
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
  compact?: boolean;
}) {
  return (
    <div className={`empty-state${compact ? " is-compact" : ""}`}>
      <Illustration art={art} size={compact ? 96 : 132} />
      <p className="empty-state-title">{title}</p>
      {children && <p className="empty-state-text">{children}</p>}
      {actions && <div className="empty-state-actions">{actions}</div>}
    </div>
  );
}

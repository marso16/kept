/**
 * The Kept mark: a bookmark (what you keep) with the signal square pinned to
 * its corner. Drawn without its ink tile, for use on dark surfaces; the
 * bookmark takes the current text colour.
 */
export function Logo({ size = 24 }: { size?: number }) {
  return (
    <svg className="logo" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <path d="M9 6h14v20l-7-5.5L9 26z" fill="currentColor" />
      <rect x="19.5" y="3" width="7" height="7" fill="var(--signal)" />
    </svg>
  );
}

/** Logo and name together. */
export function Wordmark({ size = 22 }: { size?: number }) {
  return (
    <span className="wordmark">
      <Logo size={size} />
      <span className="wordmark-text">Kept</span>
    </span>
  );
}

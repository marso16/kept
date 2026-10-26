/**
 * The Kept mark: a speech bubble holding a bookmark, a message you keep.
 * The bubble takes the app's accent; the bookmark is cut out in white.
 * (The same shapes as public/favicon.svg and the Android icon.)
 */
export function Logo({ size = 24, light = false }: { size?: number; light?: boolean }) {
  // On a coloured background the bubble turns white and the bookmark takes the colour.
  const bubble = light ? "#ffffff" : "var(--signal)";
  const mark = light ? "color-mix(in srgb, var(--signal) 88%, #000)" : "#ffffff";
  return (
    <svg className="logo" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <path
        d="M20 6h24a16 16 0 0 1 16 16v14a16 16 0 0 1-16 16H24l-11 8.5a1.5 1.5 0 0 1-2.4-1.2V50.4A16 16 0 0 1 4 36V22A16 16 0 0 1 20 6z"
        fill={bubble}
      />
      <path
        d="M24.5 17h15a1.5 1.5 0 0 1 1.5 1.5v21.2a1 1 0 0 1-1.6.8L32 35l-7.4 5.5a1 1 0 0 1-1.6-.8V18.5a1.5 1.5 0 0 1 1.5-1.5z"
        fill={mark}
      />
    </svg>
  );
}

/** Logo and name together. */
export function Wordmark({ size = 22, light = false }: { size?: number; light?: boolean }) {
  return (
    <span className="wordmark">
      <Logo size={size} light={light} />
      <span className="wordmark-text">Kept</span>
    </span>
  );
}

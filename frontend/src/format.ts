// Small display helpers.

/**
 * The chat palette: warm, earthy colours that all carry white text at 4.5:1.
 * People get one from their name, chats one from their name or their own
 * choice (CHAT_COLORS on the server; the Android ringing screen copies the
 * hex values).
 */
export const PALETTE = {
  coral: "#C9502F",
  teal: "#1F7A80",
  moss: "#3F7A57",
  ochre: "#9A6A12",
  clay: "#A4553A",
  olive: "#5E6B3A",
  rose: "#A0485C",
  slate: "#4D6876",
} as const;

export type PaletteName = keyof typeof PALETTE;
const NAMES = Object.keys(PALETTE) as PaletteName[];

export function paletteName(name: string): PaletteName {
  let h = 0;
  for (const ch of name.toLowerCase()) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return NAMES[h % NAMES.length];
}

export function avatarColour(name: string): string {
  return PALETTE[paletteName(name)];
}

export const initial = (name: string) => ([...name][0] ?? "?").toUpperCase();

const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const shortDate = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
const longDate = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
});

export const startOfDay = (ms: number) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

const daysAgo = (ms: number) => Math.round((startOfDay(Date.now()) - startOfDay(ms)) / 86_400_000);

export const clock = (ms: number) => time.format(ms);

/** Compact time for lists: 14:05, Yesterday, Tue, 3 Oct. */
export function listTime(ms: number): string {
  const d = daysAgo(ms);
  if (d === 0) return time.format(ms);
  if (d === 1) return "Yesterday";
  if (d < 7) return weekday.format(ms);
  return shortDate.format(ms);
}

/** Day separator label inside a conversation. */
export function dayLabel(ms: number): string {
  const d = daysAgo(ms);
  if (d === 0) return "Today";
  if (d === 1) return "Yesterday";
  return longDate.format(ms);
}

/** "today at 14:05", "yesterday at 09:12", "3 Oct at 18:40". */
export function lastSeen(ms: number): string {
  const d = daysAgo(ms);
  const at = time.format(ms);
  if (d === 0) return `today at ${at}`;
  if (d === 1) return `yesterday at ${at}`;
  return `${shortDate.format(ms)} at ${at}`;
}

/** Shorter, for narrow headers: "today 14:05", "yesterday 09:12", "3 Oct 18:40". */
export function lastSeenShort(ms: number): string {
  const d = daysAgo(ms);
  const at = time.format(ms);
  if (d === 0) return `today ${at}`;
  if (d === 1) return `yesterday ${at}`;
  return `${shortDate.format(ms)} ${at}`;
}

/** "40 min left", "23 h left", "6 days left". */
export function timeLeft(ms: number): string {
  const minutes = Math.max(1, Math.round((ms - Date.now()) / 60_000));
  if (minutes < 60) return `${minutes} min left`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h left`;
  return `${Math.round(hours / 24)} days left`;
}

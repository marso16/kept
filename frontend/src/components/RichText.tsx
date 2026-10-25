import type { ReactNode } from "react";

/** Web links and @mentions; everything else stays plain text. */
const TOKENS = /(https?:\/\/[^\s<>"]+)|(^|[^\w])@(\w{3,32})(?!\w)/g;

/** Trailing punctuation usually ends the sentence, not the link. */
function trimLink(url: string): [string, string] {
  const match = url.match(/[.,;:!?)\]'"]+$/);
  if (!match) return [url, ""];
  return [url.slice(0, -match[0].length), match[0]];
}

/** The web links in a text, in order. */
export function linksIn(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s<>"]+/g)].map((m) => trimLink(m[0])[0]);
}

/**
 * Message text with links you can open and @mentions of people in the chat
 * picked out (yours stronger). `members` are the chat's usernames.
 */
export function RichText({ text, me, members }: { text: string; me: string | undefined; members: string[] }) {
  const lower = new Set(members.map((m) => m.toLowerCase()));
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(TOKENS)) {
    const start = match.index ?? 0;
    if (match[1]) {
      const [url, rest] = trimLink(match[1]);
      parts.push(text.slice(last, start));
      parts.push(
        <a
          key={start}
          href={url}
          target="_blank"
          rel="noopener noreferrer nofollow"
          onClick={(e) => e.stopPropagation()}
        >
          {url}
        </a>,
      );
      last = start + url.length;
      if (rest) {
        parts.push(rest);
        last += rest.length;
      }
      continue;
    }
    const name = match[3];
    const everyone = name.toLowerCase() === "everyone";
    if (!everyone && !lower.has(name.toLowerCase())) continue;
    const at = start + match[2].length;
    parts.push(text.slice(last, at));
    const mine = everyone || name.toLowerCase() === me?.toLowerCase();
    parts.push(
      <span key={at} className={`mention${mine ? " is-me" : ""}`}>
        @{name}
      </span>,
    );
    last = at + 1 + name.length;
  }
  parts.push(text.slice(last));
  return <>{parts}</>;
}

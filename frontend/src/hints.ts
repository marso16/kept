// First-time hints: each is shown until the person dismisses it, once per device.

import { useState } from "react";

const key = (id: string) => `kept.hint.${id}`;

function seen(id: string): boolean {
  try {
    return localStorage.getItem(key(id)) === "1";
  } catch {
    return false;
  }
}

export function useHint(id: string): [boolean, () => void] {
  const [show, setShow] = useState(() => !seen(id));
  return [
    show,
    () => {
      setShow(false);
      try {
        localStorage.setItem(key(id), "1");
      } catch {
        // Private mode: it comes back next time; harmless.
      }
    },
  ];
}

/** Phones and tablets, where swipes and long presses work. */
export const touchFirst = typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;

// Light, dark, or following the device. The choice is kept on this device;
// index.html applies it before the first paint so a dark choice never flashes.

import { SystemBars, SystemBarsStyle } from "@capacitor/core";
import { useSyncExternalStore } from "react";
import { isNative } from "./platform";

export type ThemeChoice = "system" | "light" | "dark";

const KEY = "theme";
const listeners = new Set<() => void>();
const darkQuery = typeof window !== "undefined" ? window.matchMedia("(prefers-color-scheme: dark)") : null;

function read(): ThemeChoice {
  try {
    const value = localStorage.getItem(KEY);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system";
  }
}

let choice: ThemeChoice = read();

/** Whether the app is dark right now (the choice, or the device's setting). */
export function isDark(): boolean {
  return choice === "dark" || (choice === "system" && !!darkQuery?.matches);
}

/** The page, the browser's bar colour and the phone's status bar follow the theme. */
function apply() {
  const root = document.documentElement;
  if (choice === "system") delete root.dataset.theme;
  else root.dataset.theme = choice;
  const dark = isDark();
  const ground = dark ? "#141513" : "#f7f4ef";
  document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]').forEach((m) => {
    // With a fixed choice both media variants show the chosen colour.
    m.content = choice === "system" ? (m.media.includes("dark") ? "#141513" : "#f7f4ef") : ground;
  });
  if (isNative) {
    void SystemBars.setStyle({ style: dark ? SystemBarsStyle.Dark : SystemBarsStyle.Light }).catch(() => {});
  }
  listeners.forEach((l) => l());
}

export function setTheme(next: ThemeChoice) {
  choice = next;
  try {
    if (next === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, next);
  } catch {
    // Storage blocked: the choice lasts until the page closes.
  }
  apply();
}

/** Once at start-up: apply the choice and follow the device while on "system". */
export function setUpTheme() {
  apply();
  darkQuery?.addEventListener("change", () => {
    if (choice === "system") apply();
  });
}

export function useTheme(): ThemeChoice {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => choice,
  );
}

// Sound and touch: a soft sound when I send, a gentle one when a message
// arrives in the chat I am looking at, and short vibrations for gestures
// (on phones). Both can be turned off per device, and both stay silent while
// Calm is quiet (quiet hours or a pause).
//
// The sounds are made here with Web Audio, so there are no files to load.

import { useSyncExternalStore } from "react";
import { api } from "./api";

type Setting = "sounds" | "touch";
const KEYS: Record<Setting, string> = { sounds: "kept.sounds", touch: "kept.touch" };

function read(setting: Setting): boolean {
  try {
    return localStorage.getItem(KEYS[setting]) !== "off";
  } catch {
    return true;
  }
}

const settings = { sounds: read("sounds"), touch: read("touch") };
const listeners = new Set<() => void>();

export function setFeedback(setting: Setting, on: boolean) {
  settings[setting] = on;
  try {
    localStorage.setItem(KEYS[setting], on ? "on" : "off");
  } catch {
    // Private mode: the choice lasts until the page closes.
  }
  listeners.forEach((l) => l());
  if (on && setting === "sounds") play("send");
  if (on && setting === "touch") buzz("tap");
}

export function useFeedback(setting: Setting): boolean {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => settings[setting],
  );
}

export const canVibrate = typeof navigator !== "undefined" && "vibrate" in navigator;

// ---------- Calm ----------

/** Whether Calm is quiet right now, asked of the server at most every few minutes. */
let quiet = false;
let checkedAt = 0;
const CHECK_EVERY = 3 * 60 * 1000;

function refreshQuiet() {
  if (Date.now() - checkedAt < CHECK_EVERY) return;
  checkedAt = Date.now();
  api.calm().then(
    (c) => (quiet = c.quiet_now),
    () => {},
  );
}

/** Called when Calm settings change, so the next sound knows right away. */
export function setQuiet(now: boolean) {
  quiet = now;
  checkedAt = Date.now();
}

// ---------- sounds ----------

let audio: AudioContext | null = null;

function context(): AudioContext | null {
  if (!audio) {
    const Ctx =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    audio = new Ctx();
  }
  if (audio.state === "suspended") void audio.resume();
  return audio;
}

// Browsers only allow sound after the person has touched the page once.
if (typeof window !== "undefined") {
  const unlock = () => {
    if (settings.sounds) context();
    window.removeEventListener("pointerdown", unlock);
  };
  window.addEventListener("pointerdown", unlock);
}

/** One soft note: a sine that rises a little and fades out. */
function note(ctx: AudioContext, start: number, from: number, to: number, length: number, volume: number) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(from, start);
  osc.frequency.exponentialRampToValueAtTime(to, start + length * 0.6);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(volume, start + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + length);
  osc.connect(gain).connect(ctx.destination);
  osc.start(start);
  osc.stop(start + length + 0.02);
}

export function play(sound: "send" | "receive") {
  refreshQuiet();
  if (!settings.sounds || quiet || document.hidden) return;
  const ctx = context();
  if (!ctx || ctx.state !== "running") return;
  const t = ctx.currentTime + 0.01;
  if (sound === "send") {
    // A small "pop", upward.
    note(ctx, t, 480, 760, 0.11, 0.09);
  } else {
    // Two gentle notes, a fifth apart.
    note(ctx, t, 660, 660, 0.16, 0.06);
    note(ctx, t + 0.11, 990, 990, 0.24, 0.05);
  }
}

// ---------- touch ----------

const PATTERNS = {
  /** A light tick: a gesture reached its point (swipe to reply, long press). */
  tap: 10,
  /** Sent, or a reaction picked. */
  send: 14,
  /** A message arrived in the open chat. */
  receive: [12, 60, 12],
} as const;

export function buzz(kind: keyof typeof PATTERNS) {
  refreshQuiet();
  if (!settings.touch || !canVibrate) return;
  if (kind === "receive" && (quiet || document.hidden)) return;
  try {
    navigator.vibrate(PATTERNS[kind] as number | number[]);
  } catch {
    // Some browsers refuse before the first touch; nothing to do.
  }
}

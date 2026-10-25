// Notifications in the Android app, through Firebase. Android hands the app a
// token and the app makes a key of its own; the server encrypts every
// notification with that key, and the app decrypts it on the phone.

import { type PluginListenerHandle, registerPlugin } from "@capacitor/core";
import { api } from "./api";
import { answerFromPhone } from "./calls";
import type { PushStatus } from "./push";

interface KeptPushPlugin {
  status(): Promise<{ permission: "granted" | "denied" | "prompt" }>;
  /** Asks for permission if needed; the device's Firebase token and key. */
  register(): Promise<{ token: string; key: string }>;
  unregister(): Promise<void>;
  /** The notification that opened the app, if any (only once). */
  takeLaunchUrl(): Promise<{ url: string | null }>;
  /** The call accepted on the ringing screen that opened the app, if any (only once). */
  takeLaunchCall(): Promise<{ call: PhoneCall | null }>;
  fullScreenStatus(): Promise<{ allowed: boolean }>;
  openFullScreenSettings(): Promise<void>;
  addListener(event: "open", handler: (e: { url: string }) => void): Promise<PluginListenerHandle>;
  addListener(event: "call", handler: (e: PhoneCall) => void): Promise<PluginListenerHandle>;
}

interface PhoneCall {
  callId: string;
  video: boolean;
  url: string | null;
}

const KeptPush = registerPlugin<KeptPushPlugin>("KeptPush");

/** Whether calls may ring full screen on a locked phone (Android 14+ asks). */
export async function fullScreenCallsAllowed(): Promise<boolean> {
  return (await KeptPush.fullScreenStatus()).allowed;
}

export function openFullScreenSettings() {
  void KeptPush.openFullScreenSettings();
}

const TOKEN = "app-push-token";
/** Turned off in Profile: then the app stops asking. */
const OFF = "app-push-off";

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage blocked: the app asks again next time, which is harmless.
  }
}

export async function appPushStatus(): Promise<PushStatus> {
  const { app } = await api.pushInfo();
  if (!app) return "unavailable";
  const { permission } = await KeptPush.status();
  if (permission === "denied") return "blocked";
  return permission === "granted" && read(TOKEN) ? "on" : "off";
}

export async function enableAppPush() {
  const { app } = await api.pushInfo();
  if (!app) throw new Error("Notifications are not set up on this server.");
  const device = await KeptPush.register().catch((e: unknown) => {
    throw new Error(e instanceof Error ? e.message : "Notifications could not be turned on.");
  });
  await api.appPushSubscribe(device.token, device.key);
  write(TOKEN, device.token);
  write(OFF, null);
}

/** `byChoice`: turned off in Profile (remembered), not just signing out. */
export async function disableAppPush(session: string | null, byChoice = false) {
  if (byChoice) write(OFF, "1");
  const token = read(TOKEN);
  write(TOKEN, null);
  try {
    if (session && token) await api.appPushUnsubscribeAs(session, token);
  } finally {
    await KeptPush.unregister();
  }
}

let started = false;

/** After signing in: tapped notifications open their chat, and the device registers. */
export function startAppPush(onOpen: (url: string) => void) {
  if (started) return;
  started = true;
  void KeptPush.addListener("open", (e) => onOpen(e.url));
  void KeptPush.takeLaunchUrl().then(({ url }) => {
    if (url) onOpen(url);
  });
  // Accept on the ringing screen: open the chat and answer.
  const answer = (call: PhoneCall) => {
    if (call.url) onOpen(call.url);
    answerFromPhone(call.callId, call.video);
  };
  void KeptPush.addListener("call", answer);
  void KeptPush.takeLaunchCall().then(({ call }) => {
    if (call) answer(call);
  });
  void (async () => {
    const { permission } = await KeptPush.status();
    // Asks once on first use, then quietly keeps the token current.
    if (permission === "denied" || read(OFF)) return;
    await enableAppPush().catch(() => {});
  })();
}

/** On sign-out the next account registers afresh. */
export function resetAppPush() {
  started = false;
}

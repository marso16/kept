// Turning push notifications on and off for this browser.

import { api } from "./api";
import { appPushStatus, disableAppPush, enableAppPush, startAppPush } from "./apppush";
import { isNative } from "./platform";

export type PushStatus = "unsupported" | "unavailable" | "blocked" | "off" | "on";

// Inside the Android app, notifications come from the app itself (apppush.ts).
const supported = () =>
  !isNative && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

let registration: Promise<ServiceWorkerRegistration> | null = null;

/** Registers the service worker; `onOpen` handles clicks on notifications. */
export function registerServiceWorker(onOpen: (url: string) => void) {
  if (isNative) {
    startAppPush(onOpen);
    return;
  }
  if (!("serviceWorker" in navigator) || registration) return;
  registration = navigator.serviceWorker.register("/sw.js");
  registration.catch(() => {
    registration = null;
  });
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.data?.type === "open" && typeof e.data.url === "string") onOpen(e.data.url);
  });
}

function worker(): Promise<ServiceWorkerRegistration> {
  return registration ?? navigator.serviceWorker.register("/sw.js");
}

export async function pushStatus(): Promise<PushStatus> {
  if (isNative) return appPushStatus();
  if (!supported()) return "unsupported";
  const { public_key } = await api.pushInfo();
  if (!public_key) return "unavailable";
  if (Notification.permission === "denied") return "blocked";
  const subscription = await (await worker()).pushManager.getSubscription();
  return subscription && Notification.permission === "granted" ? "on" : "off";
}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const padded = base64url + "=".repeat((4 - (base64url.length % 4)) % 4);
  const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** Asks for permission (must follow a click) and registers this device. */
export async function enablePush() {
  if (isNative) return enableAppPush();
  const { public_key } = await api.pushInfo();
  if (!public_key) throw new Error("Notifications are not set up on this server.");
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    throw new Error(
      permission === "denied"
        ? "Notifications are blocked for this site. Allow them in your browser's site settings."
        : "Notifications were not allowed.",
    );
  }
  const reg = await worker();
  const subscription =
    (await reg.pushManager.getSubscription()) ??
    (await reg.pushManager
      .subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(public_key) })
      .catch((e: unknown) => {
        throw new Error(subscribeErrorText(e));
      }));
  const json = subscription.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth)
    throw new Error("The browser gave an incomplete subscription.");
  await api.pushSubscribe({ endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } });
}

/**
 * The browser could not register with its own push service (Google's for
 * Chrome, Edge and Brave; Mozilla's for Firefox). Kept's server is not involved
 * yet, so explain what usually causes it.
 */
function subscribeErrorText(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  if (!/push service/i.test(raw)) return raw;
  if ((navigator as Navigator & { brave?: unknown }).brave) {
    return 'Brave blocks push by default. Open brave://settings/privacy, turn on "Use Google services for push messaging", restart Brave and try again.';
  }
  return "Your browser could not reach its push service. A VPN, firewall, ad or DNS blocker, or a private window usually causes this. Try without them, or restart the browser.";
}

/**
 * Stops notifications on this device; `session` removes it on the server too.
 * `byChoice`: turned off in Profile, so the app stops asking.
 */
export async function disablePush(session: string | null, byChoice = false) {
  if (isNative) return disableAppPush(session, byChoice);
  if (!supported()) return;
  const reg = await navigator.serviceWorker.getRegistration();
  const subscription = await reg?.pushManager.getSubscription();
  if (!subscription) return;
  try {
    if (session) await api.pushUnsubscribeAs(session, subscription.endpoint);
  } finally {
    await subscription.unsubscribe();
  }
}

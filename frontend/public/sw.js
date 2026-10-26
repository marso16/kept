// Kept service worker: shows push notifications, opens the right chat, and
// keeps the app itself (the page, scripts, styles, icons) so Kept opens
// without a connection. Messages and files are never stored here.

const SHELL = "kept-shell-v1";
/** Old script and style versions pile up as the app updates; keep the newest. */
const MAX_ASSETS = 60;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) if (name !== SHELL) await caches.delete(name);
      await self.clients.claim();
    })(),
  ),
);

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === "navigate") {
    event.respondWith(page(request));
  } else if (url.pathname.startsWith("/assets/") || /^\/(favicon\.svg|icon-[\w-]+\.png|manifest\.webmanifest)$/.test(url.pathname)) {
    event.respondWith(asset(request));
  }
  // Everything else (/api, /files, the live connection) goes to the network as usual.
});

/** The page: fresh when online; the last copy when not. */
async function page(request) {
  const cache = await caches.open(SHELL);
  try {
    const response = await fetch(request);
    if (response.ok) await cache.put("/", response.clone());
    return response;
  } catch (err) {
    const copy = await cache.match("/");
    if (copy) return copy;
    throw err;
  }
}

/** Scripts, styles and icons: their names change with their content, so a copy is good forever. */
async function asset(request) {
  const cache = await caches.open(SHELL);
  const copy = await cache.match(request);
  if (copy) return copy;
  const response = await fetch(request);
  if (response.ok) {
    await cache.put(request, response.clone());
    const keys = await cache.keys();
    const assets = keys.filter((k) => new URL(k.url).pathname.startsWith("/assets/"));
    for (const old of assets.slice(0, Math.max(0, assets.length - MAX_ASSETS))) await cache.delete(old);
  }
  return response;
}

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    // Not JSON; show a generic notification below.
  }
  event.waitUntil(
    (async () => {
      // Kept is already on screen: the open page shows the message itself.
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      if (windows.some((w) => w.visibilityState === "visible")) return;
      await self.registration.showNotification(data.title || "Kept", {
        body: data.body || "You have a new message",
        tag: data.tag,
        renotify: Boolean(data.tag),
        icon: "/icon-192.png",
        badge: "/icon-192.png",
        data: { url: data.url || "/" },
      });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || "/", self.location.origin).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = windows.find((w) => new URL(w.url).origin === self.location.origin);
      if (open) {
        await open.focus();
        open.postMessage({ type: "open", url });
      } else {
        await self.clients.openWindow(url);
      }
    })(),
  );
});

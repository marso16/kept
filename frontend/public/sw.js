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
      // End to end: the server sends the message sealed; open it with this device's chat key.
      const opened = data.sealed ? await openSealed(data.sealed) : null;
      await self.registration.showNotification(data.title || "Kept", {
        body: opened !== null ? preview((data.prefix || "") + opened) : data.body || "You have a new message",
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

// ---------- opening sealed messages (as in src/crypto.ts and src/keys.ts) ----------

function unb64u(s) {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function chatKeyRaw(id) {
  return new Promise((resolve) => {
    const req = indexedDB.open("kept-keys", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("keys");
    req.onerror = () => resolve(null);
    req.onsuccess = () => {
      try {
        const get = req.result.transaction("keys").objectStore("keys").get(`chat:${id}`);
        get.onsuccess = () => resolve(get.result || null);
        get.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    };
  });
}

/** The text of "kx1:<chat>:<epoch>:<nonce>:<ciphertext>", or null without the key. */
async function openSealed(sealed) {
  try {
    const [chat, epoch, iv, data] = sealed.slice(4).split(":");
    const raw = await chatKeyRaw(`${chat}:${epoch}`);
    if (!raw) return null;
    const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: unb64u(iv), additionalData: new TextEncoder().encode(`kx1:${chat}:${epoch}`) },
      key,
      unb64u(data),
    );
    const payload = JSON.parse(new TextDecoder().decode(plain));
    if (payload.t) return payload.t.split("\n")[0];
    if (payload.a && payload.a.length) return payload.a.length === 1 ? "Sent a file" : `Sent ${payload.a.length} files`;
    return "New message";
  } catch {
    return null;
  }
}

function preview(text) {
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}


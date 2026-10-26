// Where I am: one reading for "send this place", and a watch that keeps a
// live location moving (only while Kept is open; browsers and the app's web
// view stop it in the background). Live shares in progress are remembered on
// this device, so a reload picks them up again.

import { api, fetchBlob } from "./api";
import { withSealed } from "./keys";

/** As the server takes it: millionths of a degree, accuracy in metres. */
export interface Place {
  lat_e6: number;
  lon_e6: number;
  accuracy_m: number | null;
}

const toPlace = (p: GeolocationPosition): Place => ({
  lat_e6: Math.round(p.coords.latitude * 1e6),
  lon_e6: Math.round(p.coords.longitude * 1e6),
  accuracy_m: Number.isFinite(p.coords.accuracy) ? Math.round(p.coords.accuracy) : null,
});

export function whyNoPlace(e: GeolocationPositionError | Error): string {
  if ("code" in e && e.code === 1)
    return "Kept is not allowed to see where you are. Allow location for Kept and try again.";
  if ("code" in e && e.code === 3) return "Finding where you are took too long. Try again outside or near a window.";
  return "Your location is not available right now.";
}

export function currentPlace(): Promise<Place> {
  return new Promise((resolve, reject) => {
    if (!("geolocation" in navigator)) return reject(new Error("no geolocation"));
    navigator.geolocation.getCurrentPosition((p) => resolve(toPlace(p)), reject, {
      enableHighAccuracy: true,
      timeout: 20_000,
      maximumAge: 30_000,
    });
  });
}

// ---------- live sharing ----------

const KEY = "kept.live";
/** Send a new position at most this often, or sooner after moving this far. */
const EVERY_MS = 15_000;
const FAR_M = 40;

interface Live {
  id: number;
  chat: number;
  until: number;
}

const watches = new Map<number, { watch: number; last: Place | null; sentAt: number }>();

function saved(): Live[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "[]") as Live[];
  } catch {
    return [];
  }
}

function save(list: Live[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    // Not remembered; it still runs until the page closes.
  }
}

/** Metres between two places (good enough for "did I move"). */
function distance(a: Place, b: Place): number {
  const lat = ((a.lat_e6 + b.lat_e6) / 2e6) * (Math.PI / 180);
  const dy = ((a.lat_e6 - b.lat_e6) / 1e6) * 111_320;
  const dx = ((a.lon_e6 - b.lon_e6) / 1e6) * 111_320 * Math.cos(lat);
  return Math.hypot(dx, dy);
}

export function startLive(id: number, chat: number, until: number) {
  if (watches.has(id) || until <= Date.now() || !("geolocation" in navigator)) return;
  save([...saved().filter((l) => l.id !== id), { id, chat, until }]);
  const entry = { watch: 0, last: null as Place | null, sentAt: Date.now() };
  entry.watch = navigator.geolocation.watchPosition(
    (p) => {
      if (Date.now() >= until) return stopWatching(id);
      const place = toPlace(p);
      const moved = !entry.last || distance(place, entry.last) >= FAR_M;
      if (Date.now() - entry.sentAt < EVERY_MS && !moved) return;
      entry.last = place;
      entry.sentAt = Date.now();
      withSealed(chat, async (sealWith) =>
        api.moveLocation(
          id,
          await sealWith({ t: "", l: { lat: place.lat_e6, lon: place.lon_e6, acc: place.accuracy_m ?? undefined } }),
        ),
      ).catch(() => stopWatching(id));
    },
    () => {},
    { enableHighAccuracy: true, maximumAge: 10_000 },
  );
  watches.set(id, entry);
  setTimeout(() => stopWatching(id), until - Date.now());
}

function stopWatching(id: number) {
  const entry = watches.get(id);
  if (entry) navigator.geolocation.clearWatch(entry.watch);
  watches.delete(id);
  save(saved().filter((l) => l.id !== id));
}

export async function stopLive(id: number) {
  stopWatching(id);
  await api.stopLocation(id);
}

/** After a reload: keep moving the live locations that have not ended. */
export function resumeLive() {
  for (const l of saved()) {
    if (l.until > Date.now() && l.chat) startLive(l.id, l.chat, l.until);
    else stopWatching(l.id);
  }
}

/** Signing out stops every live share on this device. */
export function endAllLive() {
  for (const id of [...watches.keys()]) stopWatching(id);
  save([]);
}

// ---------- map tiles ----------

export const TILE = 256;

/** Where a place falls on the whole map at zoom `z`, in pixels. */
export function worldPixel(lat: number, lon: number, z: number): [number, number] {
  const scale = TILE * 2 ** z;
  const x = ((lon + 180) / 360) * scale;
  const rad = (lat * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * scale;
  return [x, y];
}

/** Tiles come through Kept's server (so OpenStreetMap never sees who looks where). */
const tiles = new Map<string, Promise<string>>();

export function tileUrl(z: number, x: number, y: number): Promise<string> {
  const key = `${z}/${x}/${y}`;
  let url = tiles.get(key);
  if (!url) {
    url = fetchBlob(`/api/tiles/${key}`).then((b) => URL.createObjectURL(b));
    url.catch(() => tiles.delete(key));
    tiles.set(key, url);
  }
  return url;
}

/** A link to the place in a maps app (Android) or OpenStreetMap (elsewhere). */
export function mapsLink(lat: number, lon: number, android: boolean): string {
  return android
    ? `geo:${lat},${lon}?q=${lat},${lon}`
    : `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=17/${lat}/${lon}`;
}

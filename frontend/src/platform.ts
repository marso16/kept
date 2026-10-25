// Running as the website, or inside the Android app. The app carries the web
// app inside it (served from https://localhost), so everything that talks to
// the server needs its full address there.

import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { Capacitor } from "@capacitor/core";

export const isNative = Capacitor.isNativePlatform();

/** Where the server lives, for the app. */
export const SERVER = "https://kept.marcelinokeyrouz.com";

/** "/api/..." as the address to use: unchanged on the website, full inside the app. */
export function serverUrl(path: string): string {
  return isNative && path.startsWith("/") ? SERVER + path : path;
}

/** A link to give to other people (invites): always the public website. */
export function publicUrl(path: string): string {
  return (isNative ? SERVER : location.origin) + path;
}

/** The WebSocket address of the server. */
export function socketUrl(path: string): string {
  if (isNative) return SERVER.replace(/^https/, "wss") + path;
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${path}`;
}

/** Opens a web page outside the app (the phone's browser handles it, downloads included). */
export function openOutside(url: string) {
  void Browser.open({ url: serverUrl(url) });
}

/** The app's version, for the update check; null on the website. */
export async function appVersion(): Promise<{ code: number; name: string } | null> {
  if (!isNative) return null;
  const info = await App.getInfo();
  return { code: Number(info.build), name: info.version };
}

/** Once at start-up: settings that only apply inside the app. */
export function setUpPlatform() {
  if (!isNative) return;
  // Without "viewport-fit=cover" Android keeps the app clear of the status
  // and navigation bars, so the layout needs no changes.
  const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (viewport) viewport.content = "width=device-width, initial-scale=1";
  // Links to other sites open in the browser; links within Kept stay in the app.
  document.addEventListener("click", (e) => {
    const link = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!link || e.defaultPrevented) return;
    const url = new URL(link.href, location.href);
    if (url.origin === location.origin) {
      if (link.target === "_blank") {
        e.preventDefault();
        location.assign(url.pathname + url.search);
      }
      return;
    }
    if (url.protocol === "http:" || url.protocol === "https:") {
      e.preventDefault();
      openOutside(url.href);
    }
  });
}

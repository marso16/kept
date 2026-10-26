// Files are shown and downloaded through short-lived signed links: the app
// asks the server for a link (checking access), then the browser loads it
// itself, streaming large files and showing its own download progress.

import { useEffect, useState, useSyncExternalStore } from "react";
import { errorText, toast } from "./actions";
import { api } from "./api";
import type { Attachment } from "./types";
import { registerPlugin } from "@capacitor/core";
import { isNative, serverUrl } from "./platform";

const KeptFiles = registerPlugin<{
  download(options: { url: string; name: string; mime: string }): Promise<{ id: number }>;
}>("KeptFiles");

/** Reuse a link until shortly before the server lets it expire. */
const REUSE_MS = { file: 4 * 60 * 1000, thumb: 55 * 60 * 1000 };
const links = new Map<string, { url: Promise<string>; until: number }>();

export function fileUrl(id: number, thumb = false): Promise<string> {
  const key = `${id}:${thumb}`;
  const cached = links.get(key);
  if (cached && cached.until > Date.now()) return cached.url;
  // Inside the app the link needs the server's full address.
  const url = api.fileLink(id, thumb).then((r) => serverUrl(r.url));
  links.set(key, { url, until: Date.now() + (thumb ? REUSE_MS.thumb : REUSE_MS.file) });
  url.catch(() => links.delete(key));
  return url;
}

/** The link for a file once it is ready; null while loading or on error. */
export function useFileUrl(id: number, thumb = false): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    fileUrl(id, thumb).then(
      (u) => live && setUrl(u),
      () => live && setUrl(null),
    );
    return () => {
      live = false;
    };
  }, [id, thumb]);
  return url;
}

/** Downloads in progress, by attachment id: fraction done (0 to 1) and a way to stop. */
const downloads = new Map<number, { progress: number; cancel: () => void }>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());

/** Live progress of a file's download, or null when it is not downloading. */
export function useDownload(id: number): number | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => downloads.get(id)?.progress ?? null,
  );
}

export function cancelDownload(id: number) {
  downloads.get(id)?.cancel();
}

/**
 * Downloads with progress shown in the app, then saves under the file's name.
 * Clicking again while it runs does nothing; use cancelDownload to stop.
 */
export async function downloadFile(file: Attachment) {
  if (downloads.has(file.id)) return;
  if (isNative) {
    // Android's download manager saves it to Downloads/Kept, with its own progress notification.
    try {
      await KeptFiles.download({ url: `${await fileUrl(file.id)}&download=true`, name: file.name, mime: file.mime });
      toast(`Downloading ${file.name} to Downloads/Kept`);
    } catch (e) {
      toast(`Could not download ${file.name}: ${errorText(e)}`);
    }
    return;
  }
  const abort = new AbortController();
  downloads.set(file.id, { progress: 0, cancel: () => abort.abort() });
  changed();
  try {
    const url = await fileUrl(file.id);
    const res = await fetch(`${url}&download=true`, { signal: abort.signal });
    if (!res.ok || !res.body) throw new Error(`the server answered ${res.status}`);
    const total = Number(res.headers.get("content-length")) || file.size;
    const reader = res.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let received = 0;
    let shown = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      const progress = Math.min(1, received / total);
      // Redraw at most every whole percent.
      if (progress - shown >= 0.01) {
        shown = progress;
        downloads.set(file.id, { progress, cancel: () => abort.abort() });
        changed();
      }
    }
    save(new Blob(chunks, { type: file.mime }), file.name);
  } catch (e) {
    if (!abort.signal.aborted) toast(`Could not download ${file.name}: ${errorText(e)}`);
  } finally {
    downloads.delete(file.id);
    changed();
  }
}

function save(blob: Blob, name: string) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  // Give the browser time to start writing the file before freeing it.
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

/** On sign-out, so the next person on this device gets no old links. */
export function clearFiles() {
  links.clear();
  for (const d of downloads.values()) d.cancel();
}

export function humanSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}

export const isImage = (a: Attachment) => a.has_thumb;

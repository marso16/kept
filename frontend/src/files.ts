// Files are end-to-end encrypted: they are fetched through short-lived
// signed links (the server checks access), opened here with the key from
// the sealed message, and shown or saved from memory. Uploads are sealed
// here before they leave.

import { useEffect, useState, useSyncExternalStore } from "react";
import { errorText, toast } from "./actions";
import { ApiError, api, uploadFile } from "./api";
import { type SealedFile, openFile, sealFile } from "./crypto";
import { sealedFile } from "./keys";
import type { Attachment, Voice } from "./types";
import { registerPlugin } from "@capacitor/core";
import { isNative, serverUrl } from "./platform";

const KeptFiles = registerPlugin<{
  download(options: { url: string; name: string; mime: string }): Promise<{ id: number }>;
  save(options: { data: string; name: string; mime: string }): Promise<void>;
}>("KeptFiles");

/** Reuse a link until shortly before the server lets it expire. */
const REUSE_MS = { file: 4 * 60 * 1000, thumb: 55 * 60 * 1000 };
const links = new Map<string, { url: Promise<string>; until: number }>();
/** Opened files, as blob: URLs, by attachment id (for this visit). */
const opened = new Map<number, Promise<string>>();

/** The file's key and type: from an opened message, or one I just uploaded. */
const keyOf = (id: number): Attachment | undefined => sealedFile(id) ?? uploaded.get(id);

async function openedUrl(id: number, file: Attachment): Promise<string> {
  const res = await fetch(await signedLink(id, false));
  if (!res.ok) throw new Error(`the server answered ${res.status}`);
  const plain = await openFile(await res.arrayBuffer(), file.key!);
  return URL.createObjectURL(new Blob([plain], { type: file.mime }));
}

/** A URL to show the file: opened from its sealed copy. (Pictures have no separate preview file.) */
export function fileUrl(id: number, thumb = false): Promise<string> {
  const sealed = keyOf(id);
  if (sealed?.key) {
    let url = opened.get(id);
    if (!url) {
      url = openedUrl(id, sealed);
      opened.set(id, url);
      url.catch(() => opened.delete(id));
    }
    return url;
  }
  return signedLink(id, thumb);
}

function signedLink(id: number, thumb: boolean): Promise<string> {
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
  const sealed = keyOf(file.id);
  if (sealed?.key) return saveOpened({ ...file, ...sealed });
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

/** A sealed file: fetched with progress, opened here, then saved. */
async function saveOpened(file: Attachment) {
  const abort = new AbortController();
  downloads.set(file.id, { progress: 0, cancel: () => abort.abort() });
  changed();
  try {
    const res = await fetch(await signedLink(file.id, false), { signal: abort.signal });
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
      if (progress - shown >= 0.01) {
        shown = progress;
        downloads.set(file.id, { progress, cancel: () => abort.abort() });
        changed();
      }
    }
    const plain = await openFile(await new Blob(chunks).arrayBuffer(), file.key!);
    if (isNative) {
      await KeptFiles.save({ data: b64(new Uint8Array(plain)), name: file.name, mime: file.mime });
      toast(`Saved ${file.name} to Downloads/Kept`);
    } else {
      save(new Blob([plain], { type: file.mime }), file.name);
    }
  } catch (e) {
    if (!abort.signal.aborted) toast(`Could not download ${file.name}: ${errorText(e)}`);
  } finally {
    downloads.delete(file.id);
    changed();
  }
}

/** Standard base64 (for the Android bridge). */
function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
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

/** On sign-out, so the next person on this device gets no old links or opened files. */
export function clearFiles() {
  links.clear();
  for (const url of opened.values())
    url.then(
      (u) => URL.revokeObjectURL(u),
      () => {},
    );
  opened.clear();
  uploaded.clear();
  for (const d of downloads.values()) d.cancel();
}

export function humanSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}

export const isImage = (a: Attachment) => a.has_thumb;

// ---------- sending files ----------

/** Files I uploaded (sealed), with their keys, until the message carrying them is sent. */
const uploaded = new Map<number, Attachment>();

/** What a sealed message says about these uploads (their keys, names and types). */
export function sealedFiles(ids: number[]): SealedFile[] {
  return ids.flatMap((id) => {
    const a = uploaded.get(id) ?? sealedFile(id);
    if (!a?.key) return [];
    const f: SealedFile = { id, k: a.key, name: a.name, mime: a.mime, size: a.size };
    if (a.width) f.w = a.width;
    if (a.height) f.h = a.height;
    if (a.preview) f.th = a.preview;
    return [f];
  });
}

/** A small preview of a picture, carried sealed in the message (so nothing waits for the download). */
async function picturePreview(file: Blob): Promise<{ w: number; h: number; th?: string } | null> {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 48 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const size = { w: bitmap.width, h: bitmap.height, th: canvas.toDataURL("image/jpeg", 0.6) };
    bitmap.close();
    return size;
  } catch {
    return null;
  }
}

/** Seals a file on this device, then uploads it; the server stores it unread. */
export function uploadSealed(
  conversationId: number,
  file: File,
  onProgress: (fraction: number) => void,
  voice?: Voice,
) {
  let abort = () => {};
  let stopped = false;
  const promise = (async () => {
    const [sealed, picture] = await Promise.all([
      sealFile(await file.arrayBuffer()),
      file.type.startsWith("image/") ? picturePreview(file) : Promise.resolve(null),
    ]);
    if (stopped) throw new ApiError(0, "Upload cancelled.");
    const upload = uploadFile(conversationId, new Blob([sealed.sealed]), onProgress, voice);
    abort = upload.abort;
    const done = await upload.promise;
    const attachment: Attachment = {
      ...done,
      name: file.name || "file",
      mime: file.type || "application/octet-stream",
      size: file.size,
      width: picture?.w ?? null,
      height: picture?.h ?? null,
      has_thumb: file.type.startsWith("image/"),
      key: sealed.key,
      preview: picture?.th,
    };
    uploaded.set(done.id, attachment);
    return attachment;
  })();
  return {
    promise,
    abort: () => {
      stopped = true;
      abort();
    },
  };
}

// "Share to Kept" in the Android app: what another app shared (text, links,
// photos, files) waits here until the person picks a chat; then it lands in
// that chat's message box, ready to send.

import { Capacitor, registerPlugin } from "@capacitor/core";
import { isNative } from "./platform";
import { setState } from "./store";

interface SharedFile {
  /** file:// path in the app's cache (see KeptSharePlugin.java). */
  path: string;
  name: string;
  mime: string;
  size: number;
}

interface Shared {
  text: string;
  files: SharedFile[];
  /** Too large, unreadable, or past the ten-file limit. */
  skipped: number;
}

interface KeptSharePlugin {
  takePending(): Promise<{ share: Shared | null }>;
  addListener(event: "share", handler: (share: Shared) => void): Promise<unknown>;
}

const KeptShare = registerPlugin<KeptSharePlugin>("KeptShare");

/** Reads the copied files back as File objects, ready to upload. */
async function receive(shared: Shared) {
  const files: File[] = [];
  for (const f of shared.files) {
    try {
      const res = await fetch(Capacitor.convertFileSrc(f.path));
      if (!res.ok) continue;
      files.push(new File([await res.blob()], f.name, { type: f.mime }));
    } catch {
      // Unreadable now; counted as skipped below.
    }
  }
  const skipped = shared.skipped + shared.files.length - files.length;
  if (!shared.text.trim() && !files.length && !skipped) return;
  setState({ share: { text: shared.text, files, skipped, conversationId: null } });
}

let started = false;

/** Once at start-up in the app: listen for shares, and take one that opened the app. */
export function startShare() {
  if (!isNative || started) return;
  started = true;
  void KeptShare.addListener("share", (shared) => void receive(shared));
  void KeptShare.takePending().then(({ share }) => {
    if (share) void receive(share);
  });
}

/** The person picked a chat: the share goes to its message box. */
export function shareTo(conversationId: number) {
  setState((s) => (s.share ? { share: { ...s.share, conversationId } } : {}));
}

export function cancelShare() {
  setState({ share: null });
}

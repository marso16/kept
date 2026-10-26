// Profile pictures. They need the session token, so each is downloaded once
// per version and shown from memory.

import { useEffect, useState } from "react";
import { fetchBlob } from "./api";
import type { State } from "./store";

const loaded = new Map<string, Promise<string>>();

function avatarUrl(path: string): Promise<string> {
  let url = loaded.get(path);
  if (!url) {
    url = fetchBlob(path).then((blob) => URL.createObjectURL(blob));
    loaded.set(path, url);
    // A failure is not remembered, so it is tried again next time.
    url.catch(() => loaded.delete(path));
  }
  return url;
}

/** The picture at `path` (null for none), once it has loaded. */
export function useAvatar(path: string | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    setUrl(null);
    if (!path) return;
    let live = true;
    avatarUrl(path).then(
      (u) => live && setUrl(u),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [path]);
  return url;
}

let memo: { key: unknown[]; versions: Map<string, number> } | null = null;

/** A person's picture version, from whatever lists we have them in. */
export function userAvatar(s: State, username: string): number | null {
  const key = [s.profile, s.contacts, s.convos];
  if (!memo || memo.key.some((k, i) => k !== key[i])) {
    const versions = new Map<string, number>();
    for (const c of Object.values(s.convos)) {
      for (const m of c.members) if (m.avatar) versions.set(m.username, m.avatar);
    }
    for (const c of [...s.contacts.contacts, ...s.contacts.incoming]) {
      if (c.avatar) versions.set(c.username, c.avatar);
    }
    // Your own is always current, and wins.
    const me = s.session?.username;
    if (me) {
      if (s.profile?.avatar) versions.set(me, s.profile.avatar);
      else if (s.profile) versions.delete(me);
    }
    memo = { key, versions };
  }
  return memo.versions.get(username) ?? null;
}

/** A person's about line, from whatever lists we have them in. */
export function userAbout(s: State, username: string): string | null {
  if (username === s.session?.username) return s.profile?.about ?? null;
  for (const c of [...s.contacts.contacts, ...s.contacts.incoming]) {
    if (c.username === username && c.about) return c.about;
  }
  for (const c of Object.values(s.convos)) {
    const m = c.members.find((x) => x.username === username);
    if (m?.about) return m.about;
  }
  return null;
}

/** On sign-out. */
export function clearAvatars() {
  for (const url of loaded.values()) url.then(URL.revokeObjectURL, () => {});
  loaded.clear();
  memo = null;
}

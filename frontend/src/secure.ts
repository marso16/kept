// Android app: while something private is on screen (a profile picture shown
// full size), Android blocks screenshots and screen recording of the app.
// Browsers cannot do this, so on the website it does nothing.

import { registerPlugin } from "@capacitor/core";
import { useEffect } from "react";
import { isNative } from "./platform";

const KeptSecure = registerPlugin<{ setSecure(options: { on: boolean }): Promise<void> }>("KeptSecure");

/** While mounted, screenshots of the app are blocked (Android app only). */
export function useNoScreenshots() {
  useEffect(() => {
    if (!isNative) return;
    void KeptSecure.setSecure({ on: true }).catch(() => {});
    return () => {
      void KeptSecure.setSecure({ on: false }).catch(() => {});
    };
  }, []);
}

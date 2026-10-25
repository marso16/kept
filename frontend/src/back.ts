// The back button (Android's, or the browser's) steps out one layer at a
// time: a dialog or picture, then the chat, then the app. Each open layer owns
// one history entry. Closing a layer from the screen removes its entry again,
// so Back never has to be pressed twice for one thing.

import { useEffect, useRef } from "react";

const layers: (() => void)[] = [];
/** History changes run one after another: a back() must finish before the next push. */
let queue: Promise<void> = Promise.resolve();
/** Our own history.back() calls whose popstate should be ignored. */
let ownBacks = 0;
let finishBack: (() => void) | null = null;

function run(step: () => void | Promise<void>) {
  queue = queue.then(step, step);
}

function goBack(): Promise<void> {
  return new Promise((resolve) => {
    ownBacks++;
    finishBack = resolve;
    history.back();
    // If the browser never reports it (no entry to go back to), carry on.
    setTimeout(() => {
      if (finishBack === resolve) {
        ownBacks = Math.max(0, ownBacks - 1);
        finishBack = null;
        resolve();
      }
    }, 500);
  });
}

if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    if (ownBacks > 0) {
      ownBacks--;
      const done = finishBack;
      finishBack = null;
      done?.();
      return;
    }
    // The person pressed Back: close the top layer.
    layers.pop()?.();
  });
}

/** Opens a layer that Back closes. Returns the function to call when it is closed another way. */
export function pushLayer(close: () => void): () => void {
  layers.push(close);
  run(() => history.pushState({ kept: layers.length }, ""));
  return () => {
    const i = layers.lastIndexOf(close);
    if (i < 0) return; // Back already closed it.
    layers.splice(i, 1);
    run(goBack);
  };
}

/** While mounted (and `active`), Back calls `close`. */
export function useBackClose(close: () => void, active = true) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!active) return;
    const layer = () => latest.current();
    return pushLayer(layer);
  }, [active]);
}

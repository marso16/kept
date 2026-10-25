import { isNative } from "./platform";
/** Where the Android app can be downloaded (built with `make android`). */
export const ANDROID_APK = "/download/kept.apk";

/** An Android phone using Kept in the browser, not already in the app (or installed to the home screen). */
export function offerAndroidApp(): boolean {
  if (isNative || typeof navigator === "undefined" || !/Android/i.test(navigator.userAgent)) return false;
  if (document.referrer.startsWith("android-app://")) return false;
  return !window.matchMedia("(display-mode: standalone)").matches;
}

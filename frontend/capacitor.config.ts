import type { CapacitorConfig } from "@capacitor/cli";

// Kept's native Android app: the web app packaged inside, talking to the
// server at its full address (see src/platform.ts).
const config: CapacitorConfig = {
  appId: "com.marcelinokeyrouz.kept",
  appName: "Kept",
  webDir: "dist",
  android: {
    // The Android project; web tools only look at src/, so they never scan it.
    path: "mobile/android",
  },
  plugins: {
    SystemBars: {
      // The app stays clear of the status and navigation bars.
      insetsHandling: "native",
    },
  },
};

export default config;

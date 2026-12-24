// Browser tests: a real Kept server and database, driven by Chromium.
//
//   E2E_DATABASE_URL=postgres://user:pass@127.0.0.1:5432/kept_e2e npx playwright test -c e2e
//
// The Go server is built first (go build, into backend/bin) and started here unless one
// is already answering on E2E_PORT. The database must be a throwaway one: it is
// refused if it is Kept's real database ("kept").
import { defineConfig, devices } from "@playwright/test";

const port = process.env.E2E_PORT ?? "8099";
const database = process.env.E2E_DATABASE_URL ?? "";
if (!database) throw new Error("Set E2E_DATABASE_URL to a throwaway database (never Kept's real one).");
if (/\/kept(\?|$)/.test(database))
  throw new Error("E2E_DATABASE_URL points at a database named kept; use a throwaway one.");

export default defineConfig({
  testDir: ".",
  // *.manual.ts need file storage (R2); run them by hand with E2E_MANUAL=1.
  testMatch: process.env.E2E_MANUAL ? "**/*.manual.ts" : "**/*.spec.ts",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  // One server and database for every test; they make their own accounts.
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: "retain-on-failure",
    // On machines where Playwright's own browser download does not run (ARM
    // servers), point PW_CHROMIUM at a Chromium build.
    launchOptions: process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {},
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "cd backend && go build -o bin/server ./cmd/server && cd .. && ./backend/bin/server",
    cwd: "../..",
    url: `http://127.0.0.1:${port}/api/health`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: {
      PORT: port,
      DATABASE_URL: database,
      // Whatever .env says, tests send nothing out: no file storage, no
      // notifications, no admins.
      R2_ACCOUNT_ID: "",
      R2_BUCKET: "",
      R2_ACCESS_KEY_ID: "",
      R2_SECRET_ACCESS_KEY: "",
      VAPID_PRIVATE_KEY: "",
      FCM_SERVICE_ACCOUNT: "",
      ADMIN_USERS: "",
    },
  },
});

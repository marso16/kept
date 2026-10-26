// Run by hand (needs the database container): an account from before
// end-to-end encryption signs in, gets keys and new recovery codes; a device
// whose keys were cleared asks for the password and opens them again.
import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { passwordKeys } from "../src/crypto";
import { PASSWORD, register } from "./helpers";

const sql = (q: string) =>
  execFileSync("docker", ["exec", "pgdb", "psql", "-U", "ubuntu", "-d", "kept_e2e", "-tAc", q]).toString().trim();

test("an account from before encryption gets its keys on first sign-in", async ({ browser, request }) => {
  const old = await register(request, "old");
  // Make it look like an account from before: no keys; its stored password
  // is what the old app sent (here the derived secret, typed as the password).
  const salt = sql(`SELECT kdf_salt FROM users WHERE username = '${old.username}'`);
  const typed = (await passwordKeys(PASSWORD, salt)).auth;
  sql(
    `UPDATE users SET kdf = 'legacy', kdf_salt = NULL, public_key = NULL, key_box = NULL WHERE username = '${old.username}'; ` +
      `DELETE FROM recovery_codes WHERE user_id = (SELECT id FROM users WHERE username = '${old.username}')`,
  );

  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto("/");
  await page.getByLabel("Username").fill(old.username);
  await page.getByLabel("Password").fill(typed);
  await page.locator("button.btn-block").click();
  // Keys made on this device, and recovery codes to keep.
  await expect(page.locator(".recovery-codes li")).toHaveCount(10, { timeout: 20_000 });
  expect(sql(`SELECT kdf || ' ' || (public_key IS NOT NULL) FROM users WHERE username = '${old.username}'`)).toBe(
    "v1 true",
  );
  await page.getByText("I saved my codes").click();
  await page.getByRole("button", { name: "Done" }).click();

  // This device loses its keys (storage cleared): it asks for the password.
  await page.evaluate(
    () =>
      new Promise((r) => {
        const q = indexedDB.deleteDatabase("kept-keys");
        q.onsuccess = q.onerror = q.onblocked = () => r(null);
      }),
  );
  await page.reload();
  await expect(page.getByRole("heading", { name: "Open your messages" })).toBeVisible();
  await page.getByLabel("Password").fill("wrong-password");
  await page.getByRole("button", { name: "Open" }).click();
  await expect(page.locator(".unlock .error")).not.toBeEmpty();
  await page.getByLabel("Password").fill(typed);
  await page.getByRole("button", { name: "Open" }).click();
  await expect(page.getByText("Your circle starts here")).toBeVisible({ timeout: 20_000 });

  // And signing in normally works from now on.
  const fresh = await browser.newContext();
  const p2 = await fresh.newPage();
  await p2.goto("/");
  await p2.getByLabel("Username").fill(old.username);
  await p2.getByLabel("Password").fill(typed);
  await p2.locator("button.btn-block").click();
  await expect(p2.getByText("Your circle starts here")).toBeVisible({ timeout: 20_000 });
});

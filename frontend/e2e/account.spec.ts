import { expect, test } from "@playwright/test";
import { recoveryKeys } from "../src/crypto";
import { PASSWORD, noPageErrors, unique } from "./helpers";

test("a new account gets recovery codes, and a code gets you back in once, keys and all", async ({ page, request }) => {
  const clean = noPageErrors(page);
  const username = unique("rita");
  await page.goto("/");
  await page.getByRole("tab", { name: "Create account" }).click();
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.locator("button.btn-block").click();

  await expect(page.locator(".recovery-codes li")).toHaveCount(10, { timeout: 20_000 });
  const codes = (await page.locator(".recovery-codes li").allTextContents()).map((c) => c.trim());
  expect(codes[0]).toMatch(/^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/);
  const done = page.getByRole("button", { name: "Done" });
  await expect(done).toBeDisabled();
  await page.getByText("I saved my codes").click();
  await done.click();
  await expect(page.getByText("Your circle starts here")).toBeVisible();

  // The password itself never reached the server: signing in with it as typed fails.
  expect((await request.post("/api/login", { data: { username, password: PASSWORD } })).status()).toBe(401);

  // Forgot the password, on another device.
  const other = await page.context().browser()!.newContext();
  const p2 = await other.newPage();
  await p2.goto("/");
  await p2.getByText("Forgot your password?").click();
  await p2.getByLabel("Username").fill(username.toUpperCase());
  await p2.getByLabel("Recovery code").fill(codes[0].toUpperCase());
  await p2.getByLabel("New password").fill("a-new-password");
  await p2.getByRole("button", { name: "Set new password" }).click();
  await expect(p2.getByText("Your circle starts here")).toBeVisible({ timeout: 20_000 });

  // The first device was signed out, and the used code no longer opens anything.
  await expect(page.getByRole("tab", { name: "Sign in" })).toBeVisible();
  const { verifier } = await recoveryKeys(codes[0]);
  expect((await request.post("/api/recover/key", { data: { username, code: verifier } })).status()).toBe(403);
  clean();
});

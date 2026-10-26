import { expect, test } from "@playwright/test";
import { befriend, history, phone, register, signedIn } from "./helpers";

test("a place is sent once or shared live, and the sharer can stop it", async ({ browser, request }) => {
  const rae = await register(request, "rae");
  const sol = await register(request, "sol");
  const chat = await befriend(request, rae, sol);
  const [context, page] = await signedIn(browser, rae, {
    ...phone,
    geolocation: { latitude: 33.8938, longitude: 35.5018, accuracy: 18 },
    permissions: ["geolocation"],
  });
  await page.goto(`/?c=${chat}`);

  await page.locator(".icon-btn.attach").click();
  await page.getByRole("menuitem", { name: "Location" }).click();
  await page.getByRole("button", { name: "Send this place" }).click();
  await expect(page.locator(".location-title").filter({ hasText: /^Location$/ })).toBeVisible();

  await page.locator(".icon-btn.attach").click();
  await page.getByRole("menuitem", { name: "Location" }).click();
  await page.getByRole("button", { name: "15 minutes" }).click();
  await expect(page.locator(".location-title").filter({ hasText: "Live location" })).toBeVisible();

  // Walking north: the live location follows.
  await context.setGeolocation({ latitude: 33.8956, longitude: 35.5018, accuracy: 10 });
  await expect
    .poll(async () => (await history(request, sol, chat)).find((m) => m.location?.live_until)?.payload?.l?.lat, {
      timeout: 20_000,
    })
    .toBe(33_895_600);

  await page.getByRole("button", { name: "Stop sharing" }).click();
  await expect(page.locator(".location-title").filter({ hasText: "Live location ended" })).toBeVisible();
});

// Run by hand with file storage on (not in CI): sealed photo upload, opening, download.
import { expect, test } from "@playwright/test";
import { befriend, history, register, signedIn } from "./helpers";

test("photos are sealed on the way up and opened on the way down", async ({ browser, request }) => {
  const ana = await register(request, "ana");
  const ben = await register(request, "ben");
  const chat = await befriend(request, ana, ben);
  const [, a] = await signedIn(browser, ana);
  await a.goto(`/?c=${chat}`);
  await a.locator('input[type="file"]').setInputFiles(process.env.PHOTO!);
  await expect(a.locator(".pending")).toBeVisible();
  await a.waitForTimeout(3000);
  await a.locator("textarea").last().fill("look at this");
  await a.keyboard.press("Enter");
  await expect(a.locator(".msg.is-waiting")).toHaveCount(0, { timeout: 20_000 });

  // On the server: sealed text, and the file stored as unreadable bytes.
  const [m] = await history(request, ben, chat);
  expect(m.sealed).toMatch(/^kx1:/);
  expect(m.payload?.a?.[0].mime).toBe("image/jpeg");
  const raw = await (
    await request.get(`/api/conversations/${chat}/messages`, { headers: { Authorization: `Bearer ${ben.token}` } })
  ).json();
  expect(raw[0].attachments[0].mime).toBe("application/octet-stream");
  expect(raw[0].attachments[0].name).toBe("encrypted");

  // Ben's browser opens the picture.
  const [, b] = await signedIn(browser, ben);
  await b.goto(`/?c=${chat}`);
  const img = b.locator(".msg img").first();
  await expect(img).toBeVisible({ timeout: 20_000 });
  expect(await img.getAttribute("src")).toMatch(/^blob:/);
  const width = await img.evaluate((el: HTMLImageElement) => el.naturalWidth);
  expect(width).toBeGreaterThan(10);
  await b.screenshot({ path: process.env.SHOT! });

  // Clean up: deleting the message deletes its file from storage.
  const del = await request.delete(`/api/message/${m.id}`, { headers: { Authorization: `Bearer ${ana.token}` } });
  expect(del.status()).toBe(200);
});

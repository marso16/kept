import { expect, test } from "@playwright/test";
import { befriend, history, noPageErrors, phone, register, send, signedIn } from "./helpers";

test("Kept opens offline from its copy, and what you write offline is sent once when back", async ({
  browser,
  request,
}) => {
  const max = await register(request, "max");
  const ivy = await register(request, "ivy");
  const chat = await befriend(request, max, ivy);
  await send(request, ivy, chat, "Dinner at 8?");
  await send(request, max, chat, "Yes, see you there");

  const [context, page] = await signedIn(browser, max, phone);
  const clean = noPageErrors(page);
  await page.goto("/");
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload(); // the worker now controls the page and keeps a copy of it
  await page.locator(".row").first().click();
  await expect(page.locator(".msg .bubble")).toHaveCount(2);
  await page.waitForTimeout(2500); // the device copy is saved shortly after changes

  await context.setOffline(true);
  await page.reload();
  await expect(page.locator(".row")).toHaveCount(1);
  await page.locator(".row").first().click();
  await expect(page.locator(".msg .bubble")).toHaveCount(2);
  await expect(page.locator(".tag-warn")).toHaveText("Offline");
  await expect(page.locator(".toast")).toHaveCount(0);

  await page.locator("textarea").last().fill("No signal here");
  await page.keyboard.press("Enter");
  await expect(page.locator(".msg.is-waiting")).toHaveCount(1);

  await context.setOffline(false);
  await expect(page.locator(".msg.is-waiting")).toHaveCount(0, { timeout: 30_000 });
  const copies = (await history(request, ivy, chat)).filter((m) => m.body === "No signal here");
  expect(copies).toHaveLength(1);
  clean();
});

test("sending the same message twice with one key stores it once", async ({ request }) => {
  const a = await register(request, "kay");
  const b = await register(request, "lou");
  const chat = await befriend(request, a, b);
  // A sealed message, sent twice with the same key.
  await send(request, a, chat, "first");
  const sealed = (await history(request, a, chat))[0].sealed;
  const headers = { Authorization: `Bearer ${a.token}` };
  const data = { body: sealed, client_key: "same-key-1" };
  const first = await (await request.post(`/api/conversations/${chat}/messages`, { headers, data })).json();
  const second = await (await request.post(`/api/conversations/${chat}/messages`, { headers, data })).json();
  expect(second.id).toBe(first.id);
  expect(await history(request, b, chat)).toHaveLength(2);
});

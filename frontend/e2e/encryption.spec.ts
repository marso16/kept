import { expect, test } from "@playwright/test";
import { befriend, history, register, send, signedIn } from "./helpers";

test("the server stores only sealed text, and each side opens it", async ({ browser, request }) => {
  const ana = await register(request, "ana");
  const ben = await register(request, "ben");
  const chat = await befriend(request, ana, ben);
  const [, a] = await signedIn(browser, ana);
  await a.goto(`/?c=${chat}`);
  await a.locator("textarea").last().fill("the secret words");
  await a.keyboard.press("Enter");
  await expect(a.locator(".msg .bubble").filter({ hasText: "the secret words" })).toBeVisible();
  await expect(a.locator(".msg.is-waiting")).toHaveCount(0);

  const [message] = await history(request, ben, chat);
  expect(message.sealed).toMatch(/^kx1:/);
  expect(message.sealed).not.toContain("secret");
  expect(message.body).toBe("the secret words");

  // Text that is not sealed is refused.
  const plain = await request.post(`/api/conversations/${chat}/messages`, {
    headers: { Authorization: `Bearer ${ana.token}` },
    data: { body: "readable" },
  });
  expect(plain.status()).toBe(400);
});

test("someone added to a group reads what comes after, not what came before", async ({ browser, request }) => {
  const [ana, ben, cat] = await Promise.all([
    register(request, "ana"),
    register(request, "ben"),
    register(request, "cat"),
  ]);
  await befriend(request, ana, ben);
  await befriend(request, ana, cat);
  const h = { Authorization: `Bearer ${ana.token}` };
  const group = await (
    await request.post("/api/groups", { headers: h, data: { title: "Trip", members: [ben.username] } })
  ).json();
  await send(request, ana, group.id, "before cat joined");
  await request.post(`/api/conversations/${group.id}/members`, { headers: h, data: { username: cat.username } });
  // The old key no longer works for new messages: a new one is made for all three.
  await send(request, ben, group.id, "after cat joined");

  const seen = await history(request, cat, group.id);
  const texts = seen.map((m) => m.body);
  expect(texts).toContain("after cat joined");
  expect(texts).not.toContain("before cat joined");
  expect((await history(request, ana, group.id)).map((m) => m.body)).toEqual(["before cat joined", "after cat joined"]);

  // In the browser, the earlier message shows as one this device cannot open.
  const [, c] = await signedIn(browser, cat);
  await c.goto(`/?c=${group.id}`);
  await expect(c.locator(".msg .bubble").filter({ hasText: "after cat joined" })).toBeVisible();
  await expect(c.locator(".unreadable")).toHaveCount(1);
});

test("safety numbers match on both sides", async ({ browser, request }) => {
  const ana = await register(request, "ana");
  const ben = await register(request, "ben");
  const chat = await befriend(request, ana, ben);
  const numbers: string[] = [];
  for (const who of [ana, ben]) {
    const [, page] = await signedIn(browser, who);
    await page.goto(`/?c=${chat}`);
    // Narrow screens fold the chat's actions into a menu.
    const more = page.getByRole("button", { name: "More actions" });
    if (await more.isVisible()) await more.click();
    await page.getByRole("button", { name: "Encryption" }).click();
    await expect(page.locator(".safety-number")).toBeVisible();
    numbers.push((await page.locator(".safety-number").textContent()) ?? "");
  }
  expect(numbers[0]).toMatch(/^\d{60}$/);
  expect(numbers[0]).toBe(numbers[1]);
});

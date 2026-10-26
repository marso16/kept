import { expect, test } from "@playwright/test";
import { befriend, history, noPageErrors, register, send, signedIn } from "./helpers";

test("messages go both ways live, with an empty chat offering a hello first", async ({ browser, request }) => {
  const ana = await register(request, "ana");
  const ben = await register(request, "ben");
  const chat = await befriend(request, ana, ben);

  const [, a] = await signedIn(browser, ana);
  const [, b] = await signedIn(browser, ben);
  const cleanA = noPageErrors(a);
  await a.goto(`/?c=${chat}`);
  await b.goto(`/?c=${chat}`);
  await expect(a.locator(".hello-chip").first()).toBeVisible();

  await a.locator(".hello-chip").first().click();
  await expect(b.locator(".msg .bubble").filter({ hasText: "Hi" })).toBeVisible();

  await b.locator("textarea").last().fill("Dinner at 8?");
  await b.keyboard.press("Enter");
  await expect(a.locator(".msg .bubble").filter({ hasText: "Dinner at 8?" })).toBeVisible();

  // The first-time tip goes away for good.
  await a.locator(".chat .hint-tip button").click();
  await a.goto(`/?c=${chat}`);
  await expect(a.locator(".msg .bubble").first()).toBeVisible();
  await expect(a.locator(".chat .hint-tip")).toHaveCount(0);

  await send(request, ben, chat, "via the API");
  await expect(a.locator(".msg .bubble").filter({ hasText: "via the API" })).toBeVisible();
  expect((await history(request, ana, chat)).length).toBe(3);
  cleanA();
});

test("empty screens say what to do next", async ({ browser, request }) => {
  const zoe = await register(request, "zoe");
  const [, page] = await signedIn(browser, zoe);
  await page.goto("/");
  await expect(page.getByText("Your circle starts here")).toBeVisible();
  await page.getByRole("button", { name: "Add someone" }).click();
  await expect(page.getByText("No one here yet")).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy my handle" })).toBeVisible();
});

import { expect, test } from "@playwright/test";
import { phone, register, signedIn } from "./helpers";

test("a phone signs in a computer with its code, lists it, and signs it out", async ({ browser, request }) => {
  const pia = await register(request, "pia");
  const [, mobile] = await signedIn(browser, pia, phone);
  await mobile.goto("/");

  const desk = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
  });
  const computer = await desk.newPage();
  await computer.goto("/");
  await computer.getByText("Sign in with your phone instead").click();
  await expect(computer.locator(".qr")).toBeVisible();
  const code = (await computer.locator(".phone-code-text").textContent())!.trim();

  // What the camera opens.
  await mobile.goto(`/link/${code.replace("-", "")}`);
  await expect(mobile.locator(".link-device")).toHaveText("Chrome on Windows");
  await mobile.getByRole("button", { name: "Yes, sign it in" }).click();
  await expect(computer.locator(".auth")).toHaveCount(0);

  await mobile.locator(".rail-btn").filter({ hasText: "Profile" }).click();
  await mobile.locator(".settings-row").filter({ hasText: "Account" }).click();
  // Most recently used first: the computer (the test's own sign-up session is older).
  const computerRow = mobile.locator(".device").filter({ hasText: "Chrome on Windows" }).first();
  await expect(computerRow).toBeVisible();
  await expect(mobile.locator(".device").filter({ hasText: "This device" })).toHaveCount(1);
  await computerRow.getByRole("button", { name: "Sign out" }).click();
  await mobile.getByRole("button", { name: "Sure?" }).click();
  await expect(computer.locator(".auth")).toHaveCount(1);

  // A used code is gone.
  const reuse = await request.get(`/api/link/${code.replace("-", "")}`, {
    headers: { Authorization: `Bearer ${pia.token}` },
  });
  expect(reuse.status()).toBe(400);
});

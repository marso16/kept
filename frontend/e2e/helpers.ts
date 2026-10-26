import { type APIRequestContext, type Browser, type BrowserContext, type Page, expect } from "@playwright/test";
import {
  type Payload,
  chatKeyFrom,
  lockChatKey,
  lockPrivateKey,
  makeRecovery,
  newAccountKeys,
  newChatKey,
  newSalt,
  open,
  passwordKeys,
  seal,
  sealedTarget,
  unlockChatKey,
} from "../src/crypto";

/** A username no other test (or earlier run) has used. */
export const unique = (base: string) => `${base}${Date.now().toString(36).slice(-5)}${Math.floor(Math.random() * 100)}`;

export const PASSWORD = "password123";

/** An account made the way the app makes one: keys on the "device" (here, the test). */
export interface Account {
  username: string;
  token: string;
  codes: string[];
  privateKey: CryptoKey;
}

export async function register(request: APIRequestContext, base: string): Promise<Account> {
  const username = unique(base);
  const salt = newSalt();
  const { auth, wrap } = await passwordKeys(PASSWORD, salt);
  const pair = await newAccountKeys();
  const { codes, recovery } = await makeRecovery(pair.privateKey, 2);
  const keys = { salt, public_key: pair.publicKey, key_box: await lockPrivateKey(pair.privateKey, wrap), recovery };
  const res = await request.post("/api/register", { data: { username, password: auth, keys } });
  expect(res.status()).toBe(201);
  const body = await res.json();
  return { username, token: body.token, codes, privateKey: pair.privateKey };
}

const auth = (a: Account) => ({ Authorization: `Bearer ${a.token}` });

/** Makes the two contacts and opens their direct chat; returns its id. */
export async function befriend(request: APIRequestContext, a: Account, b: Account): Promise<number> {
  const me = await (await request.get("/api/me", { headers: auth(b) })).json();
  await request.post("/api/contacts/requests", { headers: auth(a), data: { handle: me.handle } });
  await request.post(`/api/contacts/${a.username}/accept`, { headers: auth(b) });
  const convo = await (
    await request.post("/api/conversations/direct", { headers: auth(a), data: { username: b.username } })
  ).json();
  return convo.id;
}

/** The chat's key for `as`: the current one, made (for every member) if there is none. */
async function currentKey(request: APIRequestContext, as: Account, chat: number) {
  const keys = await (await request.get(`/api/conversations/${chat}/keys`, { headers: auth(as) })).json();
  const mine = keys.keys.find((k: { epoch: number }) => k.epoch === keys.current);
  if (keys.current && mine) {
    return { epoch: keys.current as number, key: await chatKeyFrom(await unlockChatKey(as.privateKey, mine.wrapped)) };
  }
  const members = await (await request.get(`/api/conversations/${chat}/member-keys`, { headers: auth(as) })).json();
  const { key, raw } = await newChatKey();
  const epoch = keys.newest + 1;
  const wrapped = await Promise.all(
    members.map(async (m: { username: string; public_key: string }) => ({
      username: m.username,
      wrapped: await lockChatKey(raw, m.public_key),
    })),
  );
  const made = await request.post(`/api/conversations/${chat}/keys`, {
    headers: auth(as),
    data: { epoch, keys: wrapped },
  });
  expect(made.status()).toBe(204);
  return { epoch, key };
}

/** Sends a sealed message, as the app does. */
export async function send(
  request: APIRequestContext,
  from: Account,
  chat: number,
  text: string,
  extra: Partial<Payload> = {},
) {
  const { epoch, key } = await currentKey(request, from, chat);
  const body = await seal(chat, epoch, key, { t: text, ...extra });
  const res = await request.post(`/api/conversations/${chat}/messages`, { headers: auth(from), data: { body } });
  expect(res.status()).toBe(201);
}

export interface Opened {
  id: number;
  body: string;
  sealed: string;
  from: string;
  payload: Payload | null;
  location?: { live_until?: number };
}

/** The chat's messages as `as` sees them, opened with their keys. */
export async function history(request: APIRequestContext, as: Account, chat: number): Promise<Opened[]> {
  const list = await (await request.get(`/api/conversations/${chat}/messages`, { headers: auth(as) })).json();
  const keys = await (await request.get(`/api/conversations/${chat}/keys`, { headers: auth(as) })).json();
  const byEpoch = new Map<number, CryptoKey>();
  for (const k of keys.keys) byEpoch.set(k.epoch, await chatKeyFrom(await unlockChatKey(as.privateKey, k.wrapped)));
  return Promise.all(
    list.map(async (m: { id: number; body: string; from: string; location?: { live_until?: number } }) => {
      const target = sealedTarget(m.body);
      const key = target ? byEpoch.get(target.epoch) : undefined;
      const payload = key ? await open(m.body, key).catch(() => null) : null;
      return { id: m.id, from: m.from, sealed: m.body, body: payload?.t ?? "", payload, location: m.location };
    }),
  );
}

/** A browser signed in as `account` through the sign-in form, as a person would. */
export async function signedIn(browser: Browser, account: Account, options = {}): Promise<[BrowserContext, Page]> {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  await page.goto("/");
  await page.getByLabel("Username").fill(account.username);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.locator("button.btn-block").click();
  await expect(page.locator(".auth")).toHaveCount(0, { timeout: 20_000 });
  return [context, page];
}

export const phone = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  userAgent:
    "Mozilla/5.0 (Linux; Android 15; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36",
};

/** Fails the test on any uncaught error in the page. */
export function noPageErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  return () => expect(errors).toEqual([]);
}

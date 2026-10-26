// Signing in, with end-to-end keys: the password is turned into keys here,
// and only a secret derived from it goes to the server (see crypto.ts).
// Accounts from before encryption get their keys the first time they sign
// in on an updated device.

import { ApiError, api } from "./api";
import {
  type AccountKeyPair,
  codeFor,
  lockPrivateKey,
  lockPrivateKeyFor,
  makeRecovery,
  newAccountKeys,
  newSalt,
  passwordKeys,
  publicOf,
  recoveryKeys,
  unlockPrivateKey,
  unlockPrivateKeyFrom,
} from "./crypto";
import { myKeys, saveMyKeys } from "./keys";
import type { AccountKeys, AuthResponse } from "./types";

/** A signed-in session, and recovery codes to show if new ones were made. */
export interface SignedIn {
  res: AuthResponse;
  codes: string[] | null;
}

const WRONG = "That username and password do not match.";

/** New keys for an account: what the server stores, and the codes to show. */
async function makeKeys(
  password: string,
): Promise<{ keys: AccountKeys; auth: string; pair: AccountKeyPair; codes: string[] }> {
  const salt = newSalt();
  const { auth, wrap } = await passwordKeys(password, salt);
  const pair = await newAccountKeys();
  const { codes, recovery } = await makeRecovery(pair.privateKey);
  const keys = { salt, public_key: pair.publicKey, key_box: await lockPrivateKey(pair.privateKey, wrap), recovery };
  return { keys, auth, pair, codes };
}

export async function register(username: string, password: string): Promise<SignedIn> {
  const { keys, auth, pair, codes } = await makeKeys(password);
  const res = await api.register(username, auth, keys);
  await saveMyKeys(res.username, pair.privateKey, pair.publicKey);
  return { res, codes };
}

/** An account from before encryption, signed in with its old password: it gets keys now. */
async function setUp(res: AuthResponse, password: string): Promise<SignedIn> {
  const { keys, auth, pair, codes } = await makeKeys(password);
  await api.setupKeys(password, auth, keys, res.token);
  await saveMyKeys(res.username, pair.privateKey, pair.publicKey);
  return { res, codes };
}

async function openWithPassword(res: AuthResponse, password: string, salt: string): Promise<CryptoKey> {
  const { wrap } = await passwordKeys(password, salt);
  try {
    return await unlockPrivateKey(res.key_box!, wrap);
  } catch {
    throw new ApiError(403, "Your keys could not be opened with that password.");
  }
}

export async function signIn(username: string, password: string): Promise<SignedIn> {
  const pre = await api.prelogin(username);
  if (pre.kdf === "legacy") {
    const res = await api.login(username, password);
    return setUp(res, password);
  }
  const { auth } = await passwordKeys(password, pre.salt);
  let res: AuthResponse;
  try {
    res = await api.login(username, auth);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) throw new ApiError(401, WRONG);
    throw e;
  }
  const privateKey = await openWithPassword(res, password, pre.salt);
  await saveMyKeys(res.username, privateKey, await publicOf(privateKey));
  return { res, codes: null };
}

/**
 * A device signed in already (from before, or its keys were cleared) opens
 * its keys with the password. Returns new recovery codes if it had to set
 * keys up.
 */
export async function unlock(username: string, password: string, token: string): Promise<string[] | null> {
  const mine = await api.myKey();
  if (mine.kdf === "legacy" || !mine.key_box || !mine.salt) {
    const { codes } = await setUp({ token, username }, password);
    return codes;
  }
  const privateKey = await openWithPassword({ token, username, key_box: mine.key_box }, password, mine.salt);
  await saveMyKeys(username, privateKey, await publicOf(privateKey));
  return null;
}

/** Forgot the password: a recovery code opens the key, which is locked again with the new password. */
export async function recover(username: string, code: string, newPassword: string): Promise<SignedIn> {
  const pre = await api.prelogin(username);
  if (pre.kdf === "legacy") {
    // Codes from before encryption: the server checks them as typed.
    const res = await api.recover(username, code, newPassword);
    return setUp(res, newPassword);
  }
  const { verifier, wrap } = await recoveryKeys(code);
  const { key_box } = await api.recoverKey(username, verifier);
  let privateKey: CryptoKey;
  try {
    privateKey = await unlockPrivateKey(key_box, wrap);
  } catch {
    throw new ApiError(403, "That username and code do not match.");
  }
  const salt = newSalt();
  const fresh = await passwordKeys(newPassword, salt);
  const res = await api.recover(username, verifier, fresh.auth, salt, await lockPrivateKey(privateKey, fresh.wrap));
  await saveMyKeys(res.username, privateKey, await publicOf(privateKey));
  return { res, codes: null };
}

/** What the server checks my password by (for changing it, deleting the account and the like). */
export async function passwordSecret(password: string): Promise<string> {
  const pre = await api.prelogin(myKeys().username);
  if (pre.kdf === "legacy") return password;
  return (await passwordKeys(password, pre.salt)).auth;
}

export async function changePassword(current: string, next: string) {
  const { privateKey, username } = myKeys();
  const pre = await api.prelogin(username);
  const { auth: currentAuth } = await passwordKeys(current, pre.salt);
  const salt = newSalt();
  const fresh = await passwordKeys(next, salt);
  await api.changePassword(currentAuth, fresh.auth, salt, await lockPrivateKey(privateKey, fresh.wrap));
}

export async function newRecoveryCodes(password: string): Promise<string[]> {
  const { privateKey } = myKeys();
  const { codes, recovery } = await makeRecovery(privateKey);
  await api.newRecoveryCodes(await passwordSecret(password), recovery);
  return codes;
}

// ---------- signing in a computer with the phone ----------

/** The computer: a one-time key pair, whose public half the phone locks the private key for. */
export async function startComputerSignIn() {
  const once = await newAccountKeys();
  const start = await api.linkStart(once.publicKey);
  if (start.code !== (await codeFor(once.publicKey))) throw new Error("the server gave a code for another key");
  return { start, once };
}

export async function finishComputerSignIn(res: AuthResponse, once: AccountKeyPair): Promise<AuthResponse> {
  if (!res.key_box) throw new Error("the phone did not send its key");
  const privateKey = await unlockPrivateKeyFrom(once.privateKey, res.key_box);
  await saveMyKeys(res.username, privateKey, await publicOf(privateKey));
  return res;
}

/** The phone: checks the computer's key matches its code, then locks my private key for it. */
export async function approveComputer(code: string, computerKey: string | null) {
  const plain = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!computerKey || (await codeFor(computerKey)) !== plain) {
    throw new ApiError(400, "That code does not match this computer. Get a new code on it and try again.");
  }
  await api.linkApprove(plain, await lockPrivateKeyFor(myKeys().privateKey, computerKey));
}

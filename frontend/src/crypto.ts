// End-to-end encryption, the parts that do the cryptography. Only WebCrypto
// is used, so this runs the same in browsers, the Android app's web view and
// Node (the browser tests use it to make accounts).
//
// - Your password never leaves the device: PBKDF2 turns it into a secret,
//   then HKDF splits that into what signing in sends ("auth") and a key
//   that locks your private key ("wrap").
// - Each account has an ECDH P-256 key pair. Things for one person (a chat
//   key, your private key for a new computer) are locked to their public
//   key: a one-time ECDH key, HKDF, then AES-GCM.
// - Each chat key (AES-256-GCM) seals messages as
//   "kx1:<chat>:<epoch>:<nonce>:<ciphertext>", with "kx1:<chat>:<epoch>"
//   bound in, so a sealed message cannot be moved to another chat or key.
// - Files get their own random key, carried inside the sealed message.

const subtle = globalThis.crypto.subtle;
const text = new TextEncoder();
const words = new TextDecoder();

export const SEALED_PREFIX = "kx1:";
const PBKDF2_ROUNDS = 600_000;

// ---------- encodings ----------

export function b64u(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < view.length; i += 0x8000) s += String.fromCharCode(...view.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function unb64u(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

export const random = (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n));

// ---------- password ----------

export const newSalt = () => b64u(random(16));

/** What signing in sends instead of the password, and the key that locks the private key. */
export async function passwordKeys(password: string, salt: string): Promise<{ auth: string; wrap: CryptoKey }> {
  const base = await subtle.importKey("raw", text.encode(password), "PBKDF2", false, ["deriveBits"]);
  const master = await subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: unb64u(salt), iterations: PBKDF2_ROUNDS },
    base,
    256,
  );
  const hkdf = await subtle.importKey("raw", master, "HKDF", false, ["deriveBits", "deriveKey"]);
  const auth = await subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: text.encode("kept auth v1") },
    hkdf,
    256,
  );
  const wrap = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: text.encode("kept key-box v1") },
    hkdf,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  return { auth: hex(auth), wrap };
}

// ---------- AES-GCM boxes ----------

/** "nonce.ciphertext", base64url. */
async function lock(key: CryptoKey, plain: Uint8Array<ArrayBuffer>, bound?: string): Promise<string> {
  const iv = random(12);
  const params: AesGcmParams = { name: "AES-GCM", iv };
  if (bound) params.additionalData = text.encode(bound);
  return `${b64u(iv)}.${b64u(await subtle.encrypt(params, key, plain))}`;
}

async function unlock(key: CryptoKey, box: string, bound?: string): Promise<ArrayBuffer> {
  const [iv, data] = box.split(".");
  if (!iv || !data) throw new Error("not a key box");
  const params: AesGcmParams = { name: "AES-GCM", iv: unb64u(iv) };
  if (bound) params.additionalData = text.encode(bound);
  return subtle.decrypt(params, key, unb64u(data));
}

// ---------- account keys ----------

const ECDH: EcKeyImportParams = { name: "ECDH", namedCurve: "P-256" };

export interface AccountKeyPair {
  privateKey: CryptoKey;
  publicKey: string;
}

export async function newAccountKeys(): Promise<AccountKeyPair> {
  const pair = await subtle.generateKey(ECDH, true, ["deriveBits"]);
  return { privateKey: pair.privateKey, publicKey: b64u(await subtle.exportKey("spki", pair.publicKey)) };
}

/** The public key that goes with a private key (spki, base64url). */
export async function publicOf(privateKey: CryptoKey): Promise<string> {
  const { kty, crv, x, y } = await subtle.exportKey("jwk", privateKey);
  const pub = await subtle.importKey("jwk", { kty, crv, x, y }, ECDH, true, []);
  return b64u(await subtle.exportKey("spki", pub));
}

/** The private key, locked with a key only its owner can make. */
export async function lockPrivateKey(privateKey: CryptoKey, wrap: CryptoKey): Promise<string> {
  return lock(wrap, new Uint8Array(await subtle.exportKey("pkcs8", privateKey)), "kept private key");
}

export async function unlockPrivateKey(box: string, wrap: CryptoKey): Promise<CryptoKey> {
  const pkcs8 = await unlock(wrap, box, "kept private key");
  return subtle.importKey("pkcs8", pkcs8, ECDH, true, ["deriveBits"]);
}

// ---------- locking for one person (their public key) ----------

async function sharedKey(privateKey: CryptoKey, publicKey: CryptoKey, salt: Uint8Array<ArrayBuffer>, purpose: string) {
  const secret = await subtle.deriveBits({ name: "ECDH", public: publicKey }, privateKey, 256);
  const hkdf = await subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: text.encode(purpose) },
    hkdf,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

const importPublic = (spki: string) => subtle.importKey("spki", unb64u(spki), ECDH, false, []);

/** Locks bytes for whoever holds the private key of `publicKey`: "onetimekey.nonce.ciphertext". */
export async function lockFor(publicKey: string, plain: Uint8Array<ArrayBuffer>, purpose: string): Promise<string> {
  const once = await subtle.generateKey(ECDH, true, ["deriveBits"]);
  const oncePublic = new Uint8Array(await subtle.exportKey("raw", once.publicKey));
  const key = await sharedKey(once.privateKey, await importPublic(publicKey), oncePublic, purpose);
  return `${b64u(oncePublic)}.${await lock(key, plain, purpose)}`;
}

export async function unlockWith(privateKey: CryptoKey, box: string, purpose: string): Promise<ArrayBuffer> {
  const dot = box.indexOf(".");
  const oncePublic = unb64u(box.slice(0, dot));
  const sender = await subtle.importKey("raw", oncePublic, ECDH, false, []);
  const key = await sharedKey(privateKey, sender, oncePublic, purpose);
  return unlock(key, box.slice(dot + 1), purpose);
}

/** My private key for a new device of mine (its one-time public key). */
export async function lockPrivateKeyFor(privateKey: CryptoKey, devicePublicKey: string): Promise<string> {
  return lockFor(devicePublicKey, new Uint8Array(await subtle.exportKey("pkcs8", privateKey)), "kept new device");
}

export async function unlockPrivateKeyFrom(deviceKey: CryptoKey, box: string): Promise<CryptoKey> {
  const pkcs8 = await unlockWith(deviceKey, box, "kept new device");
  return subtle.importKey("pkcs8", pkcs8, ECDH, true, ["deriveBits"]);
}

// ---------- chat keys and sealed messages ----------

export async function newChatKey(): Promise<{ key: CryptoKey; raw: Uint8Array<ArrayBuffer> }> {
  const raw = random(32);
  return { key: await chatKeyFrom(raw), raw };
}

export const chatKeyFrom = (raw: Uint8Array<ArrayBuffer> | ArrayBuffer) =>
  subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);

export const lockChatKey = (raw: Uint8Array<ArrayBuffer>, memberPublicKey: string) =>
  lockFor(memberPublicKey, raw, "kept chat key");

export const unlockChatKey = async (privateKey: CryptoKey, wrapped: string) =>
  new Uint8Array(await unlockWith(privateKey, wrapped, "kept chat key"));

/** What a sealed message carries. */
export interface Payload {
  /** The text (or a poll's question, a list item). */
  t: string;
  /** Files: their keys and what they are. */
  a?: SealedFile[];
  /** A place: millionths of a degree, and metres. */
  l?: { lat: number; lon: number; acc?: number };
}

export interface SealedFile {
  id: number;
  /** The file's own key. */
  k: string;
  name: string;
  mime: string;
  size: number;
  w?: number;
  h?: number;
  /** A tiny preview (data: URL) for pictures. */
  th?: string;
}

/** Where sealed text belongs: chat and key epoch. */
export function sealedTarget(sealed: string): { chat: number; epoch: number } | null {
  if (!sealed.startsWith(SEALED_PREFIX)) return null;
  const [chat, epoch] = sealed.slice(SEALED_PREFIX.length).split(":");
  const c = Number(chat);
  const e = Number(epoch);
  return Number.isInteger(c) && Number.isInteger(e) ? { chat: c, epoch: e } : null;
}

export async function seal(chat: number, epoch: number, key: CryptoKey, payload: Payload): Promise<string> {
  const head = `${SEALED_PREFIX}${chat}:${epoch}`;
  const box = await lock(key, text.encode(JSON.stringify(payload)), head);
  return `${head}:${box.replace(".", ":")}`;
}

export async function open(sealed: string, key: CryptoKey): Promise<Payload> {
  const parts = sealed.slice(SEALED_PREFIX.length).split(":");
  const [chat, epoch, iv, data] = parts;
  const head = `${SEALED_PREFIX}${chat}:${epoch}`;
  const plain = await unlock(key, `${iv}.${data}`, head);
  const payload = JSON.parse(words.decode(plain)) as Payload;
  if (typeof payload.t !== "string") throw new Error("not a message");
  return payload;
}

// ---------- files ----------

/** A file sealed with its own new key: nonce followed by ciphertext. */
export async function sealFile(data: ArrayBuffer): Promise<{ sealed: Uint8Array<ArrayBuffer>; key: string }> {
  const raw = random(32);
  const key = await subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const iv = random(12);
  const body = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv }, key, data));
  const sealed = new Uint8Array(12 + body.length);
  sealed.set(iv);
  sealed.set(body, 12);
  return { sealed, key: b64u(raw) };
}

export async function openFile(sealed: ArrayBuffer, fileKey: string): Promise<ArrayBuffer> {
  const key = await subtle.importKey("raw", unb64u(fileKey), "AES-GCM", false, ["decrypt"]);
  const bytes = new Uint8Array(sealed);
  return subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12) }, key, bytes.subarray(12));
}

// ---------- recovery codes ----------

const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** "k7wq-m3np-xc2h-9tfd": 16 characters, about 79 bits. */
export function newRecoveryCode(): string {
  const chars = [...random(16)].map((b) => ALPHABET[b % ALPHABET.length]);
  return [0, 4, 8, 12].map((i) => chars.slice(i, i + 4).join("")).join("-");
}

/** From a code: what the server checks it by, and the key that locks a copy of the private key. */
export async function recoveryKeys(code: string): Promise<{ verifier: string; wrap: CryptoKey }> {
  const plain = code.toLowerCase().replace(/[^a-z0-9]/g, "");
  const hkdf = await subtle.importKey("raw", text.encode(plain), "HKDF", false, ["deriveBits", "deriveKey"]);
  const verifier = await subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: text.encode("kept recovery verify v1") },
    hkdf,
    256,
  );
  const wrap = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: text.encode("kept recovery wrap v1") },
    hkdf,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  return { verifier: hex(verifier), wrap };
}

/** Recovery codes for the private key: the codes to show, and what the server stores. */
export async function makeRecovery(privateKey: CryptoKey, count = 10) {
  const codes = Array.from({ length: count }, newRecoveryCode);
  const recovery = await Promise.all(
    codes.map(async (code) => {
      const { verifier, wrap } = await recoveryKeys(code);
      return { verifier, key_box: await lockPrivateKey(privateKey, wrap) };
    }),
  );
  return { codes, recovery };
}

// ---------- signing in a computer ----------

const LINK_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** The code shown for a computer's one-time key (as the server derives it). */
export async function codeFor(publicKey: string): Promise<string> {
  const digest = new Uint8Array(await subtle.digest("SHA-256", text.encode(publicKey)));
  return [...digest.subarray(0, 8)].map((b) => LINK_ALPHABET[b % LINK_ALPHABET.length]).join("");
}

// ---------- verifying ----------

/**
 * A safety number for two people: 60 digits from both public keys, the same
 * on both sides. If it matches on both phones, nobody is in between.
 */
export async function safetyNumber(a: { name: string; key: string }, b: { name: string; key: string }) {
  const [x, y] = [a, b].sort((p, q) => (p.name.toLowerCase() < q.name.toLowerCase() ? -1 : 1));
  const digest = new Uint8Array(
    await subtle.digest(
      "SHA-512",
      text.encode(`kept safety v1|${x.name.toLowerCase()}|${x.key}|${y.name.toLowerCase()}|${y.key}`),
    ),
  );
  const groups: string[] = [];
  for (let i = 0; i < 12; i++) {
    const n = ((digest[i * 4] << 24) | (digest[i * 4 + 1] << 16) | (digest[i * 4 + 2] << 8) | digest[i * 4 + 3]) >>> 0;
    groups.push(String(n % 100_000).padStart(5, "0"));
  }
  return groups;
}

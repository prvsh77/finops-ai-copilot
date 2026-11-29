import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// RFC 6238 TOTP (SHA-1, 6 digits, 30 s step) — the parameters every authenticator app supports.
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const STEP_SECONDS = 30;

function base32Encode(buffer) {
  let bits = "";
  for (const byte of buffer) bits += byte.toString(2).padStart(8, "0");
  let out = "";
  for (let i = 0; i < bits.length; i += 5) out += ALPHABET[parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];
  return out;
}

function base32Decode(input) {
  let bits = "";
  for (const ch of String(input).replace(/=+$/, "").toUpperCase()) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error("Invalid base32 secret.");
    bits += idx.toString(2).padStart(5, "0");
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

function codeAt(key, counter) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

export function generateTotpSecret() {
  return base32Encode(randomBytes(20));
}

/**
 * Returns the matching time-step counter, or null. Callers must persist the counter
 * and reject any later code whose counter is not strictly greater (replay protection).
 */
export function verifyTotp(secret, code, { now = Date.now(), window = 1 } = {}) {
  if (!secret || !/^\d{6}$/.test(String(code ?? ""))) return null;
  const key = base32Decode(secret);
  const current = Math.floor(now / 1000 / STEP_SECONDS);
  const given = Buffer.from(String(code));
  for (let drift = -window; drift <= window; drift++) {
    const counter = current + drift;
    if (counter < 0) continue;
    if (timingSafeEqual(Buffer.from(codeAt(key, counter)), given)) return counter;
  }
  return null;
}

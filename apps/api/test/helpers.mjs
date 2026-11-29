import { createHmac } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Name of the backend the HTTP suites run against: "json" (default) or "postgres". */
export const TEST_BACKEND = process.env.TEST_DATA_BACKEND === "postgres" ? "postgres" : "json";

// Must run before any src/ module is imported, because config is read at import time.
export async function startServer(prefix = "finops-test-") {
  let pgEnv = null;
  if (TEST_BACKEND === "postgres") {
    const { provisionPostgres } = await import("./pg-harness.mjs");
    pgEnv = await provisionPostgres();
    Object.assign(process.env, pgEnv.env);
  } else {
    // Force the throwaway file store: a DATABASE_URL exported in the developer's shell must never
    // receive test writes. PostgreSQL runs only via TEST_DATA_BACKEND=postgres (PGlite or TEST_DATABASE_URL).
    process.env.DATA_BACKEND = "json";
    delete process.env.DATABASE_URL;
    delete process.env.DATABASE_URL_UNPOOLED;
    process.env.API_DATA_FILE = join(await mkdtemp(join(tmpdir(), prefix)), "data.json");
  }
  const { createAppServer } = await import("../src/server.mjs");
  const server = await createAppServer();
  // Tear down the provisioned database whenever the server closes (tests close it directly).
  if (pgEnv) {
    const { closeDb } = await import("../src/db/index.mjs");
    server.on("close", () => {
      closeDb().then(() => pgEnv.cleanup()).catch((e) => console.error("pg cleanup failed:", e.message));
    });
  }
  await new Promise((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  return { server, base, close: () => new Promise((resolve) => server.close(resolve)) };
}

export function client(base) {
  return async function api(method, path, { token, body, raw, headers = {} } = {}) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: response.status, body: json };
  };
}

export async function registerOrg(api, suffix) {
  const res = await api("POST", "/auth/register", {
    body: {
      email: `owner-${suffix}@example.com`,
      password: "SecurePass123!",
      first_name: "Owner",
      last_name: suffix,
      company_name: `Org ${suffix}`,
      accept_terms: true,
    },
  });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  return {
    token: res.body.data.access_token,
    refresh: res.body.data.refresh_token,
    user: res.body.data.user,
    org: res.body.data.organization,
    email: `owner-${suffix}@example.com`,
  };
}

// Independent RFC 6238 implementation so tests do not trust the code under test.
function base32Decode(input) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of input.replace(/=+$/, "").toUpperCase()) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) throw new Error(`bad base32 char ${ch}`);
    bits += idx.toString(2).padStart(5, "0");
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

export function totp(base32Secret, timeMs = Date.now()) {
  const counter = Math.floor(timeMs / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", base32Decode(base32Secret)).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, "0");
}

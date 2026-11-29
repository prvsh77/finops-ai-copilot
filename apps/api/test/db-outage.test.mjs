// Database outage handling with the PostgreSQL backend. The app connects through a local TCP proxy
// that the test can cut, which simulates the database disappearing (works for PGlite and for a real
// server via TEST_DATABASE_URL).
import assert from "node:assert/strict";
import net from "node:net";
import { after, before, test } from "node:test";
import { provisionPostgres } from "./pg-harness.mjs";
import { client } from "./helpers.mjs";

let pgEnv;
let proxy;
let sockets = new Set();
let app;
let api;
let cut = false;

before(async () => {
  pgEnv = await provisionPostgres();
  const target = new URL(pgEnv.env.DATABASE_URL);
  proxy = net.createServer((inbound) => {
    if (cut) { inbound.destroy(); return; }
    // "localhost" may resolve to IPv6 on CI runners; the service container listens on IPv4.
    const host = target.hostname === "localhost" ? "127.0.0.1" : target.hostname;
    const outbound = net.connect(Number(target.port || 5432), host);
    for (const s of [inbound, outbound]) { sockets.add(s); s.on("close", () => sockets.delete(s)); s.on("error", () => {}); }
    inbound.pipe(outbound).pipe(inbound);
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const viaProxy = new URL(pgEnv.env.DATABASE_URL);
  viaProxy.hostname = "127.0.0.1";
  viaProxy.port = String(proxy.address().port);
  Object.assign(process.env, pgEnv.env, { DATABASE_URL: viaProxy.toString(), DATABASE_CONNECT_TIMEOUT_MS: "1000" });
  const { createAppServer } = await import("../src/server.mjs");
  app = await createAppServer();
  await new Promise((r) => app.listen(0, r));
  api = client(`http://127.0.0.1:${app.address().port}/api/v1`);
});

after(async () => {
  await new Promise((r) => app.close(r));
  const { closeDb } = await import("../src/db/index.mjs");
  await closeDb();
  for (const s of sockets) s.destroy();
  await new Promise((r) => proxy.close(r));
  await pgEnv.cleanup();
});

test("a database outage returns 503 (never a silent fallback) and readiness fails", async () => {
  assert.equal((await api("GET", "/ready")).status, 200);
  assert.equal((await api("POST", "/auth/login", { body: { email: "nobody@example.com", password: "x".repeat(12) } })).status, 401);

  cut = true;
  for (const s of sockets) s.destroy();

  const login = await api("POST", "/auth/login", { body: { email: "nobody@example.com", password: "x".repeat(12) } });
  assert.equal(login.status, 503);
  assert.equal(login.body.error.code, "DATABASE_UNAVAILABLE");
  assert.ok(!JSON.stringify(login.body).includes("postgres://"), "no connection details leaked");
  const ready = await api("GET", "/ready");
  assert.equal(ready.status, 503);
  assert.equal(ready.body.data.database.ok, false);
  // Liveness is independent of the database.
  assert.equal((await api("GET", "/health")).status, 200);

  cut = false;
  assert.equal((await api("GET", "/ready")).status, 200, "recovers once the database is back");
});

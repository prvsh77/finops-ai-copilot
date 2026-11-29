import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import { client, registerOrg, startServer, totp } from "./helpers.mjs";

let ctx;
let api;
let A; // general-purpose tenant
let B; // second tenant: cross-tenant victim, later MFA
let C; // tenant used for RBAC demotion

before(async () => {
  ctx = await startServer("finops-sec-");
  api = client(ctx.base);
  A = await registerOrg(api, "a");
  B = await registerOrg(api, "b");
  C = await registerOrg(api, "c");
});

after(async () => {
  await ctx.close();
});

// ---------------------------------------------------------------- health / readiness

test("readiness reports the data backend and database health", async () => {
  const res = await api("GET", "/ready");
  assert.equal(res.status, 200);
  assert.equal(res.body.data.status, "ready");
  assert.equal(res.body.data.database.ok, true);
  assert.equal(res.body.data.database.backend, process.env.TEST_DATA_BACKEND === "postgres" ? "postgres" : "json");
  if (res.body.data.database.backend === "postgres") assert.equal(res.body.data.migrations.pending, 0);
  // Liveness stays dependency-free.
  assert.equal((await api("GET", "/health")).status, 200);
});

// ---------------------------------------------------------------- HTTP input

test("malformed JSON body returns 400, not 500", async () => {
  const res = await api("POST", "/auth/login", { raw: "{not json" });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "INVALID_JSON");
});

test("oversized request body is rejected with 413", async () => {
  const res = await api("POST", "/auth/login", { raw: JSON.stringify({ email: "x".repeat(2 * 1024 * 1024) }) }).catch((e) => ({ status: "conn-error", e }));
  // Server may close the socket after responding; either way it must not accept the body.
  assert.ok(res.status === 413 || res.status === "conn-error", `got ${res.status}`);
});

// ---------------------------------------------------------------- sessions

test("logout revokes the access token and its refresh token", async () => {
  const login = await api("POST", "/auth/login", { body: { email: A.email, password: "SecurePass123!" } });
  assert.equal(login.status, 200);
  const { access_token, refresh_token } = login.body.data;

  assert.equal((await api("GET", "/organization", { token: access_token })).status, 200);
  assert.equal((await api("POST", "/auth/logout", { token: access_token })).status, 204);

  assert.equal((await api("GET", "/organization", { token: access_token })).status, 401);
  assert.equal((await api("POST", "/auth/refresh", { body: { refresh_token } })).status, 401);
  // Other sessions are unaffected.
  assert.equal((await api("GET", "/organization", { token: A.token })).status, 200);
});

test("login response never exposes password hash or MFA secret", async () => {
  const login = await api("POST", "/auth/login", { body: { email: A.email, password: "SecurePass123!" } });
  assert.equal(login.status, 200);
  assert.equal(login.body.data.user.password_hash, undefined);
  assert.equal(login.body.data.user.mfa_secret, undefined);
});

// ---------------------------------------------------------------- tenant isolation

test("AI conversation history is not readable or writable across tenants", async () => {
  const chat = await api("POST", "/ai/chat", { token: B.token, body: { query: "Summarise my cash position" } });
  assert.equal(chat.status, 200);
  const convoId = chat.body.data.conversation_id;

  const own = await api("GET", `/ai/history?conversation_id=${convoId}`, { token: B.token });
  assert.equal(own.status, 200);
  assert.ok(own.body.data.length >= 2);

  const foreignRead = await api("GET", `/ai/history?conversation_id=${convoId}`, { token: A.token });
  assert.equal(foreignRead.status, 404);

  const foreignWrite = await api("POST", "/ai/chat", { token: A.token, body: { query: "hi", conversation_id: convoId } });
  assert.equal(foreignWrite.status, 404);

  const after = await api("GET", `/ai/history?conversation_id=${convoId}`, { token: B.token });
  assert.equal(after.body.data.length, own.body.data.length);
});

test("an admin cannot modify or delete users of another organization", async () => {
  const patch = await api("PATCH", `/users/${B.user.id}`, { token: A.token, body: { status: "suspended", role: "executive_viewer" } });
  assert.equal(patch.status, 404);
  const del = await api("DELETE", `/users/${B.user.id}`, { token: A.token });
  assert.equal(del.status, 404);
  assert.equal((await api("GET", "/organization", { token: B.token })).status, 200);
});

test("PATCH cannot move vendors, customers or transactions to another tenant (mass assignment)", async () => {
  const vendor = (await api("POST", "/vendors", { token: A.token, body: { vendor: "Acme Parts", category: "Supplies" } })).body.data;
  const customer = (await api("POST", "/customers", { token: A.token, body: { customer: "Big Buyer", segment: "Enterprise" } })).body.data;
  const txn = (await api("POST", "/transactions", { token: A.token, body: { amount: 10, description: "coffee" } })).body.data;

  for (const [path, item] of [["/vendors", vendor], ["/customers", customer], ["/transactions", txn]]) {
    const res = await api("PATCH", `${path}/${item.id}`, { token: A.token, body: { organization_id: B.org.id, id: "hijacked", created_at: "2000-01-01T00:00:00.000Z" } });
    assert.equal(res.status, 200, `${path} PATCH`);
    assert.equal(res.body.data.organization_id, A.org.id, `${path} organization_id must not change`);
    assert.equal(res.body.data.id, item.id, `${path} id must not change`);
    assert.equal((await api("GET", `${path}/${item.id}`, { token: A.token })).status, 200);
    assert.equal((await api("GET", `${path}/${item.id}`, { token: B.token })).status, 404);
  }
});

test("invoice upload never references another tenant's vendor", async () => {
  const noVendor = await api("POST", "/invoices/upload", { token: A.token, body: { file_name: "inv.pdf", amount: 1200 } });
  assert.equal(noVendor.status, 201);
  assert.equal(noVendor.body.data.vendor_id, null, "must not default to a hardcoded (other tenant's) vendor");

  const bVendor = (await api("POST", "/vendors", { token: B.token, body: { vendor: "B Only", category: "X" } })).body.data;
  const foreign = await api("POST", "/invoices/upload", { token: A.token, body: { file_name: "inv.pdf", amount: 1200, vendor_id: bVendor.id } });
  assert.equal(foreign.status, 404);

  const aVendor = (await api("POST", "/vendors", { token: A.token, body: { vendor: "A Own", category: "X" } })).body.data;
  const own = await api("POST", "/invoices/upload", { token: A.token, body: { file_name: "inv.pdf", amount: 1200, vendor_id: aVendor.id } });
  assert.equal(own.status, 201);
  assert.equal(own.body.data.vendor_id, aVendor.id);
});

test("transaction import rejects duplicate external ids atomically", async () => {
  const listCount = async () => (await api("GET", "/transactions?per_page=200", { token: C.token })).body.data.length;
  const first = await api("POST", "/transactions/import", { token: C.token, body: { transactions: [
    { amount: 10, description: "a", external_id: "bank-1" },
    { amount: 20, description: "b", external_id: "bank-2" },
  ] } });
  assert.equal(first.status, 201);
  const afterFirst = await listCount();

  // Re-importing bank-2 alongside a new row must import neither (no partial import).
  const dup = await api("POST", "/transactions/import", { token: C.token, body: { transactions: [
    { amount: 30, description: "c", external_id: "bank-3" },
    { amount: 20, description: "b", external_id: "bank-2" },
  ] } });
  assert.equal(dup.status, 409);
  assert.equal(await listCount(), afterFirst);

  const inBatch = await api("POST", "/transactions/import", { token: C.token, body: { transactions: [
    { amount: 1, description: "x", external_id: "bank-9" },
    { amount: 1, description: "x", external_id: "bank-9" },
  ] } });
  assert.equal(inBatch.status, 409);
  assert.equal(await listCount(), afterFirst);

  // The same external id in another organization is fine.
  const other = await api("POST", "/transactions/import", { token: B.token, body: { transactions: [{ amount: 5, description: "z", external_id: "bank-2" }] } });
  assert.equal(other.status, 201);
});

test("objects in JSON bodies are never interpreted as query operators", async () => {
  // Own conversation exists, so an operator that matched "any of mine" would pass the ownership check.
  await api("POST", "/ai/chat", { token: A.token, body: { query: "hello" } });
  for (const injected of [{ ne: "x" }, { in: ["a"] }, { gt: "" }]) {
    const chat = await api("POST", "/ai/chat", { token: A.token, body: { query: "hi", conversation_id: injected } });
    assert.equal(chat.status, 400, `conversation_id ${JSON.stringify(injected)}`);
  }

  const mk = async (name, balance) => (await api("POST", "/bank-accounts/connect", {
    token: A.token, body: { institution_name: name, account_number: `${Math.random()}`.slice(2, 12), balance_current: balance, currency: "INR" },
  })).body.data;
  const rich = await mk("Rich", 1000);
  const empty = await mk("Empty", 0);
  const res = await api("POST", "/treasury/transfers", { token: A.token, body: {
    source_account_id: { in: [empty.id] }, destination_account_id: { in: [rich.id] }, amount: 1000, currency: "INR",
  } });
  assert.equal(res.status, 400);
  const accounts = (await api("GET", "/bank-accounts", { token: A.token })).body.data;
  assert.equal(accounts.find((a) => a.id === empty.id).balance_current, 0, "no overdraft");

  const inv = await api("POST", "/invoices/upload", { token: A.token, body: { file_name: "x.pdf", amount: 5, vendor_id: { ne: "x" } } });
  assert.equal(inv.status, 400);
});

test("clients cannot choose vendor or customer ids", async () => {
  const v = await api("POST", "/vendors", { token: A.token, body: { id: "vnd_chosen", vendor: "X", category: "Y" } });
  assert.equal(v.status, 201);
  assert.notEqual(v.body.data.id, "vnd_chosen");
  const c = await api("POST", "/customers", { token: A.token, body: { id: "cust_chosen", customer: "Z", segment: "SMB" } });
  assert.equal(c.status, 201);
  assert.notEqual(c.body.data.id, "cust_chosen");
});

test("deleted vendors and customers disappear from lists", async () => {
  const v = (await api("POST", "/vendors", { token: A.token, body: { vendor: "Short Lived", category: "Temp" } })).body.data;
  assert.equal((await api("DELETE", `/vendors/${v.id}`, { token: A.token })).status, 204);
  const list = (await api("GET", "/vendors", { token: A.token })).body.data;
  assert.ok(!list.some((x) => x.id === v.id), "deleted vendor still listed");
  assert.equal((await api("GET", `/vendors/${v.id}`, { token: A.token })).status, 404);
});

test("user role updates are restricted to known, non-super roles", async () => {
  const res = await api("PATCH", `/users/${A.user.id}`, { token: A.token, body: { role: "super_admin" } });
  assert.equal(res.status, 400);
  const bogus = await api("PATCH", `/users/${A.user.id}`, { token: A.token, body: { role: "god" } });
  assert.equal(bogus.status, 400);
});

// ---------------------------------------------------------------- API keys

test("API key permissions are limited to its scopes", async () => {
  const created = await api("POST", "/api-keys", { token: A.token, body: { name: "read-only", scopes: ["dashboard:read"] } });
  assert.equal(created.status, 201);
  const key = created.body.data.api_key;

  assert.equal((await api("GET", "/dashboard/summary", { token: key })).status, 200);
  assert.equal((await api("POST", "/api-keys", { token: key, body: { name: "escalate", scopes: ["dashboard:read"] } })).status, 403);
  assert.equal((await api("POST", "/payments", { token: key, body: { amount: 10, rail: "ach", beneficiary_name: "x", beneficiary_account_number: "1" } })).status, 403);
});

test("API keys cannot act on a human user's MFA or sessions", async () => {
  const created = await api("POST", "/api-keys", { token: A.token, body: { name: "low", scopes: ["dashboard:read"] } });
  const key = created.body.data.api_key;
  assert.equal((await api("POST", "/auth/mfa/setup", { token: key })).status, 403);
  assert.equal((await api("POST", "/auth/mfa/confirm", { token: key, body: { code: "000000" } })).status, 403);
  assert.equal((await api("GET", "/sessions", { token: key })).status, 403);
  assert.equal((await api("DELETE", "/sessions/ses_x", { token: key })).status, 403);
  assert.equal((await api("POST", "/auth/logout", { token: key })).status, 403);
});

test("API keys cannot be created with unknown or wildcard scopes", async () => {
  const res = await api("POST", "/api-keys", { token: A.token, body: { name: "bad", scopes: ["*"] } });
  assert.equal(res.status, 400);
});

// ---------------------------------------------------------------- treasury

test("treasury transfers reject invalid amounts, same-account and currency mismatches", async () => {
  const mk = async (name, balance, currency) => (await api("POST", "/bank-accounts/connect", {
    token: A.token,
    body: { institution_name: name, account_number: `${Math.random()}`.slice(2, 12), balance_current: balance, currency },
  })).body.data;
  const inr1 = await mk("Bank One", 1000, "INR");
  const inr2 = await mk("Bank Two", 500, "INR");
  const usd = await mk("Bank USD", 100, "USD");

  const transfer = (body) => api("POST", "/treasury/transfers", { token: A.token, body: { source_account_id: inr1.id, destination_account_id: inr2.id, currency: "INR", ...body } });

  for (const amount of [-100, 0, "abc", 0.001, Number.MAX_SAFE_INTEGER]) {
    const res = await transfer({ amount });
    assert.equal(res.status, 400, `amount ${amount} should be rejected, got ${res.status}`);
  }
  assert.equal((await transfer({ amount: 10, destination_account_id: inr1.id })).status, 400);
  assert.equal((await transfer({ amount: 10, destination_account_id: usd.id })).status, 400);
  assert.equal((await transfer({ amount: 10, currency: "USD" })).status, 400);

  const accounts = (await api("GET", "/bank-accounts", { token: A.token })).body.data;
  assert.equal(accounts.find((a) => a.id === inr1.id).balance_current, 1000);
  assert.equal(accounts.find((a) => a.id === inr2.id).balance_current, 500);

  const okRes = await transfer({ amount: 100.5 });
  assert.equal(okRes.status, 201);
  const after = (await api("GET", "/bank-accounts", { token: A.token })).body.data;
  assert.equal(after.find((a) => a.id === inr1.id).balance_current, 899.5);
  assert.equal(after.find((a) => a.id === inr2.id).balance_current, 600.5);
});

// ---------------------------------------------------------------- payments

const paymentBody = { amount: 2500, rail: "ach", beneficiary_name: "Vendor Co", beneficiary_account_number: "999" };

test("payment state machine rejects invalid transitions", async () => {
  const created = await api("POST", "/payments", { token: A.token, body: paymentBody });
  assert.equal(created.status, 201);
  const id = created.body.data.id;

  assert.equal((await api("POST", `/payments/${id}/cancel`, { token: A.token })).status, 200);
  assert.equal((await api("POST", `/payments/${id}/release`, { token: A.token })).status, 409);
  assert.equal((await api("POST", `/payments/${id}/hold`, { token: A.token, body: { reason: "x" } })).status, 409);
});

test("payment creation ignores client-supplied status and validates amount", async () => {
  const forced = await api("POST", "/payments", { token: A.token, body: { ...paymentBody, status: "settled" } });
  assert.equal(forced.status, 201);
  assert.equal(forced.body.data.status, "pending");

  for (const amount of [-5, 0, "abc"]) {
    assert.equal((await api("POST", "/payments", { token: A.token, body: { ...paymentBody, amount } })).status, 400);
  }
});

test("Idempotency-Key prevents duplicate payments", async () => {
  const headers = { "Idempotency-Key": "pay-once-123" };
  const first = await api("POST", "/payments", { token: A.token, body: paymentBody, headers });
  const second = await api("POST", "/payments", { token: A.token, body: paymentBody, headers });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal(second.body.data.id, first.body.data.id);

  const reused = await api("POST", "/payments", { token: A.token, body: { ...paymentBody, amount: 1 }, headers });
  assert.equal(reused.status, 409);

  // Keys are scoped per organization.
  const otherOrg = await api("POST", "/payments", { token: B.token, body: paymentBody, headers });
  assert.equal(otherOrg.status, 201);
  assert.notEqual(otherOrg.body.data.id, first.body.data.id);
});

// ---------------------------------------------------------------- persistence

test("concurrent writes are not lost", async () => {
  const before = (await api("GET", "/bank-accounts", { token: C.token })).body.data.length;
  await Promise.all(Array.from({ length: 25 }, (_, i) => api("POST", "/bank-accounts/connect", {
    token: C.token,
    body: { institution_name: `Bank ${i}`, account_number: `ACC${i}`, balance_current: 1, currency: "INR" },
  })));
  const afterCount = (await api("GET", "/bank-accounts", { token: C.token })).body.data.length;
  assert.equal(afterCount - before, 25);
});

test("simultaneous opposing transfers neither deadlock nor lose money", async () => {
  // Without a fixed lock order, X->Y and Y->X transactions deadlock on a real server (40P01 -> 500).
  const mk = async (name) => (await api("POST", "/bank-accounts/connect", {
    token: A.token, body: { institution_name: name, account_number: `${Math.random()}`.slice(2, 12), balance_current: 100, currency: "INR" },
  })).body.data;
  const x = await mk("Opposing X");
  const y = await mk("Opposing Y");
  const transfer = (from, to) => api("POST", "/treasury/transfers", {
    token: A.token, body: { source_account_id: from.id, destination_account_id: to.id, amount: 5, currency: "INR" },
  });
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? transfer(x, y) : transfer(y, x))));
  assert.deepEqual([...new Set(results.map((r) => r.status))], [201], `statuses: ${results.map((r) => r.status)}`);
  const accounts = (await api("GET", "/bank-accounts", { token: A.token })).body.data;
  assert.equal(accounts.find((a) => a.id === x.id).balance_current, 100);
  assert.equal(accounts.find((a) => a.id === y.id).balance_current, 100);
});

test("concurrent transfers never overdraw an account", async () => {
  const mk = async (name, balance) => (await api("POST", "/bank-accounts/connect", {
    token: A.token, body: { institution_name: name, account_number: `${Math.random()}`.slice(2, 12), balance_current: balance, currency: "INR" },
  })).body.data;
  const src = await mk("Race Source", 100);
  const dst = await mk("Race Dest", 0);
  const results = await Promise.all(Array.from({ length: 15 }, () => api("POST", "/treasury/transfers", {
    token: A.token, body: { source_account_id: src.id, destination_account_id: dst.id, amount: 10, currency: "INR" },
  })));
  const statuses = results.map((r) => r.status);
  assert.equal(statuses.filter((s) => s === 201).length, 10, `statuses: ${statuses}`);
  assert.ok(statuses.every((s) => s === 201 || s === 400), `unexpected statuses: ${statuses}`);
  const accounts = (await api("GET", "/bank-accounts", { token: A.token })).body.data;
  assert.equal(accounts.find((a) => a.id === src.id).balance_current, 0);
  assert.equal(accounts.find((a) => a.id === dst.id).balance_current, 100);
});

test("concurrent requests with the same Idempotency-Key create exactly one payment", async () => {
  const countPayments = async () => (await api("GET", "/payments?per_page=200", { token: C.token })).body.data.length;
  const before = await countPayments();
  const headers = { "Idempotency-Key": `race-${Date.now()}` };
  const results = await Promise.all(Array.from({ length: 10 }, () => api("POST", "/payments", { token: C.token, body: paymentBody, headers })));
  const ok = results.filter((r) => r.status === 201);
  assert.ok(results.every((r) => r.status === 201 || (r.status === 409 && r.body.error.code === "IDEMPOTENCY_IN_PROGRESS")), `statuses: ${results.map((r) => r.status)}`);
  assert.ok(ok.length >= 1);
  assert.equal(new Set(ok.map((r) => r.body.data.id)).size, 1);
  assert.equal(await countPayments(), before + 1);
});

// ---------------------------------------------------------------- RBAC

test("role permissions are enforced on finance endpoints and follow role changes", async () => {
  const demote = await api("PATCH", `/users/${C.user.id}`, { token: C.token, body: { role: "executive_viewer" } });
  assert.equal(demote.status, 200);

  assert.equal((await api("GET", "/payments", { token: C.token })).status, 200);
  assert.equal((await api("GET", "/transactions", { token: C.token })).status, 200);
  assert.equal((await api("POST", "/payments", { token: C.token, body: paymentBody })).status, 403);
  assert.equal((await api("POST", "/treasury/transfers", { token: C.token, body: { source_account_id: "a", destination_account_id: "b", amount: 1, currency: "INR" } })).status, 403);
  assert.equal((await api("POST", "/api-keys", { token: C.token, body: { name: "k", scopes: ["dashboard:read"] } })).status, 403);
  assert.equal((await api("PATCH", `/users/${C.user.id}`, { token: C.token, body: { role: "admin" } })).status, 403);
});

// ---------------------------------------------------------------- MFA

test("MFA uses real TOTP codes, rejects wrong and replayed codes", async () => {
  const setup = await api("POST", "/auth/mfa/setup", { token: B.token });
  assert.equal(setup.status, 200);
  const secret = setup.body.data.secret;
  assert.match(secret, /^[A-Z2-7]{32}$/);

  const right = totp(secret);
  const wrong = String((Number(right) + 1) % 1_000_000).padStart(6, "0");
  assert.equal((await api("POST", "/auth/mfa/confirm", { token: B.token, body: { code: wrong } })).status, 401);
  if (right !== "123456") {
    assert.equal((await api("POST", "/auth/mfa/confirm", { token: B.token, body: { code: "123456" } })).status, 401);
  }
  const confirm = await api("POST", "/auth/mfa/confirm", { token: B.token, body: { code: right } });
  assert.equal(confirm.status, 200);
  assert.equal(confirm.body.data.user.mfa_secret, undefined);

  const login = await api("POST", "/auth/login", { body: { email: B.email, password: "SecurePass123!" } });
  assert.equal(login.body.data.mfa_required, true);
  const mfa_token = login.body.data.mfa_token;

  assert.equal((await api("POST", "/auth/mfa/verify", { body: { mfa_token, code: wrong } })).status, 401);
  const next = totp(secret, Date.now() + 30_000);
  const verify = await api("POST", "/auth/mfa/verify", { body: { mfa_token, code: next } });
  assert.equal(verify.status, 200);
  assert.ok(verify.body.data.access_token);

  const replay = await api("POST", "/auth/mfa/verify", { body: { mfa_token, code: next } });
  assert.equal(replay.status, 401);
});

// ---------------------------------------------------------------- password reset

test("password reset revokes existing sessions", async () => {
  const forgot = await api("POST", "/auth/forgot-password", { body: { email: A.email } });
  assert.equal(forgot.status, 200);
  const reset = await api("POST", "/auth/reset-password", { body: { token: forgot.body.data.reset_token, password: "NewSecurePass456!" } });
  assert.equal(reset.status, 200);
  assert.equal((await api("GET", "/organization", { token: A.token })).status, 401);
  assert.equal((await api("POST", "/auth/refresh", { body: { refresh_token: A.refresh } })).status, 401);
  // Reset tokens are single-use.
  const again = await api("POST", "/auth/reset-password", { body: { token: forgot.body.data.reset_token, password: "AnotherPass789!" } });
  assert.equal(again.status, 401);
});

// ---------------------------------------------------------------- streaming / export

test("SSE stream and file export responses carry CORS headers", async () => {
  const stream = await fetch(`${ctx.base}/ai/stream`, {
    method: "POST",
    headers: { Authorization: `Bearer ${B.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: "cash runway" }),
  });
  assert.equal(stream.status, 200);
  assert.ok(stream.headers.get("access-control-allow-origin"));
  assert.match(await stream.text(), /\[DONE\]/);

  const exp = await fetch(`${ctx.base}/export?resource=payments&format=csv`, { headers: { Authorization: `Bearer ${B.token}` } });
  assert.equal(exp.status, 200);
  assert.ok(exp.headers.get("access-control-allow-origin"));
  await exp.text();
});

test("export rejects unknown resource or format", async () => {
  assert.equal((await api("GET", "/export?resource=users&format=csv", { token: B.token })).status, 400);
  assert.equal((await api("GET", "/export?resource=payments&format=exe", { token: B.token })).status, 400);
});

// ---------------------------------------------------------------- config

test("production refuses to start without a strong JWT_SECRET", () => {
  const configUrl = pathToFileURL(fileURLToPath(new URL("../src/config.mjs", import.meta.url))).href;
  const run = (env) => spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(configUrl)})`], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
    encoding: "utf8",
  });
  // DATA_BACKEND=json isolates this test to the JWT rule (production otherwise requires PostgreSQL).
  assert.notEqual(run({ NODE_ENV: "production", DATA_BACKEND: "json" }).status, 0);
  assert.notEqual(run({ NODE_ENV: "production", DATA_BACKEND: "json", JWT_SECRET: "short" }).status, 0);
  assert.equal(run({ NODE_ENV: "production", DATA_BACKEND: "json", JWT_SECRET: "x".repeat(48) }).status, 0);
});

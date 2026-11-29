// PostgreSQL-specific tests. Run on PGlite (in-process PostgreSQL) by default, or on a real server
// when TEST_DATABASE_URL is set (CI). PGlite has a single backend, so it verifies SQL, constraints,
// migrations and transaction rollback, but NOT row-lock behaviour under true concurrency.
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { provisionPostgres } from "./pg-harness.mjs";

let pgEnv;
let pg;
let PgBackend;
let mig;
let backend;

before(async () => {
  pgEnv = await provisionPostgres();
  pg = (await import("pg")).default;
  ({ PgBackend } = await import("../src/db/pg-backend.mjs"));
  mig = await import("../src/db/migrate.mjs");
  const dbConfig = { url: pgEnv.env.DATABASE_URL, sslMode: "disable", poolMax: 4, connectionTimeoutMs: 3000, statementTimeoutMs: 10000, idleTimeoutMs: 10000 };
  backend = new PgBackend(dbConfig, { schema: pgEnv.env.DATABASE_SCHEMA });
  await backend.init();
});

after(async () => {
  await backend?.close();
  await pgEnv?.cleanup();
});

async function rawClient(searchPath = pgEnv.env.DATABASE_SCHEMA) {
  const c = new pg.Client({ connectionString: pgEnv.env.DATABASE_URL });
  await c.connect();
  if (searchPath) await c.query(`SET search_path TO "${searchPath}"`);
  return c;
}

test("reports the PostgreSQL server under test", async (t) => {
  const c = await rawClient();
  try {
    const { rows } = await c.query("SELECT current_setting('server_version_num')::int AS num, version() AS full_version");
    t.diagnostic(`database under test: ${pgEnv.kind} — ${rows[0].full_version}`);
    assert.ok(rows[0].num >= 140000, "PostgreSQL 14 or newer is required");
    if (process.env.EXPECT_PG_MAJOR) {
      assert.equal(Math.floor(rows[0].num / 10000), Number(process.env.EXPECT_PG_MAJOR), "unexpected server major version");
    }
  } finally {
    await c.end();
  }
});

// ---------------------------------------------------------------- configuration

test("database config: no silent JSON fallback in production, TLS required", async () => {
  const { resolveDatabaseConfig } = await import("../src/config.mjs");
  assert.throws(() => resolveDatabaseConfig({}, "production"), /Production requires DATABASE_URL/);
  assert.equal(resolveDatabaseConfig({ DATA_BACKEND: "json" }, "production").backend, "json");
  assert.throws(() => resolveDatabaseConfig({ DATA_BACKEND: "postgres" }, "development"), /requires DATABASE_URL/);
  assert.throws(() => resolveDatabaseConfig({ DATA_BACKEND: "mongo" }, "development"), /must be 'json' or 'postgres'/);
  const prod = resolveDatabaseConfig({ DATABASE_URL: "postgres://u:p@db.example.com/app" }, "production");
  assert.equal(prod.backend, "postgres");
  assert.equal(prod.sslMode, "require");
  assert.throws(() => resolveDatabaseConfig({ DATABASE_URL: "postgres://x/y", DATABASE_SSL_MODE: "disable" }, "production"), /not allowed in production/);
  assert.throws(() => resolveDatabaseConfig({ DATABASE_URL: "postgres://x/y", DATABASE_POOL_MAX: "0" }, "development"), /DATABASE_POOL_MAX/);
  const dev = resolveDatabaseConfig({ DATABASE_URL: "postgres://x/y", DATABASE_URL_UNPOOLED: "postgres://direct/y" }, "development");
  assert.equal(dev.unpooledUrl, "postgres://direct/y");
  assert.equal(dev.sslMode, "disable");
});

test("pool options: TLS controlled by config (sslmode in URL ignored), credentials never logged", async () => {
  const { buildPoolOptions, describeDbError } = await import("../src/db/pg-backend.mjs");
  const base = { connectionTimeoutMs: 1000, statementTimeoutMs: 1000, idleTimeoutMs: 1000, poolMax: 3 };
  const req = buildPoolOptions({ ...base, url: "postgres://u:secret@h/db?sslmode=disable", sslMode: "require" }, { schema: null });
  assert.deepEqual(req.ssl, { rejectUnauthorized: true });
  assert.ok(!req.connectionString.includes("sslmode"));
  assert.equal(req.statement_timeout, 1000);
  assert.equal(req.max, 3);
  assert.deepEqual(buildPoolOptions({ ...base, url: "postgres://h/db", sslMode: "no-verify" }, { schema: null }).ssl, { rejectUnauthorized: false });
  assert.equal(buildPoolOptions({ ...base, url: "postgres://h/db", sslMode: "disable" }, { schema: null }).ssl, false);
  assert.throws(() => buildPoolOptions({ ...base, url: "postgres://h/db", sslMode: "disable" }, { schema: "x; drop" }), /Invalid identifier/);
  const msg = describeDbError(new Error("connect failed for postgres://admin:hunter2@db.internal:5432/app"));
  assert.ok(!msg.includes("hunter2") && msg.includes("[redacted-url]"));

  // Poolers (e.g. PgBouncer) may reject the statement_timeout startup parameter: 0 omits it,
  // while the client-side query timeout still applies.
  const pooled = buildPoolOptions({ ...base, statementTimeoutMs: 0, url: "postgres://h/db", sslMode: "require" }, { schema: null });
  assert.equal("statement_timeout" in pooled, false);
  assert.ok(pooled.query_timeout > 0);
  const { resolveDatabaseConfig } = await import("../src/config.mjs");
  assert.equal(resolveDatabaseConfig({ DATABASE_URL: "postgres://x/y", DATABASE_STATEMENT_TIMEOUT_MS: "0" }, "development").statementTimeoutMs, 0);
});

// ---------------------------------------------------------------- migrations

test("migrations: all applied and tracked; re-running applies nothing", async () => {
  const files = await mig.loadMigrations();
  assert.ok(files.length >= 3);
  const c = await rawClient();
  try {
    const s = await mig.status(c);
    assert.equal(s.pending.length, 0);
    assert.deepEqual(s.applied.map((a) => a.version), files.map((f) => f.version));
    const rerun = await mig.migrate(c);
    assert.deepEqual(rerun.applied, []);
  } finally {
    await c.end();
  }
});

test("migrations: an edited applied migration is detected (checksum mismatch)", async () => {
  const files = await mig.loadMigrations();
  const applied = new Map([[files[0].version, { name: files[0].name, checksum: "0".repeat(64) }]]);
  assert.throws(() => mig.plan(files, applied), /modified after it was applied/);
  assert.throws(() => mig.plan(files, new Map([["99999", { name: "ghost", checksum: "x" }]])), /missing from/);
});

test("migrations: a failing migration is rolled back completely and not recorded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "finops-mig-"));
  await writeFile(join(dir, "00001_ok.sql"), "CREATE TABLE mig_ok (id int PRIMARY KEY);");
  await writeFile(join(dir, "00002_broken.sql"), "CREATE TABLE mig_partial (id int);\nSELECT this_function_does_not_exist();");
  const schema = `mig_${process.pid}`;
  const c = await rawClient(null);
  try {
    await c.query(`CREATE SCHEMA "${schema}"`);
    await c.query(`SET search_path TO "${schema}"`);
    await assert.rejects(mig.migrate(c, { dir }), /00002_broken\.sql failed and was rolled back/);
    const tables = (await c.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY 1`, [schema])).rows.map((r) => r.table_name);
    assert.deepEqual(tables, ["mig_ok", "schema_migrations"]);
    const versions = (await c.query("SELECT version FROM schema_migrations")).rows.map((r) => r.version);
    assert.deepEqual(versions, ["00001"]);
    const dry = await mig.migrate(c, { dir, dryRun: true });
    assert.deepEqual(dry.pending, ["00002_broken.sql"]);
  } finally {
    // PGlite shares one session across connections, so restore the search_path explicitly.
    await c.query("RESET search_path");
    await c.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await c.end();
  }
});

test("migrations: file validation rejects bad names, gaps and transaction control", async () => {
  const mk = async (files) => {
    const dir = await mkdtemp(join(tmpdir(), "finops-migv-"));
    for (const [name, sql] of Object.entries(files)) await writeFile(join(dir, name), sql);
    return dir;
  };
  await assert.rejects(mig.loadMigrations(await mk({ "1_bad.sql": "SELECT 1;" })), /Invalid migration filename/);
  await assert.rejects(mig.loadMigrations(await mk({ "00001_a.sql": "SELECT 1;", "00003_c.sql": "SELECT 1;" })), /contiguous/);
  await assert.rejects(mig.loadMigrations(await mk({ "00001_a.sql": "BEGIN;\nSELECT 1;\nCOMMIT;" })), /transaction control/);
});

// ---------------------------------------------------------------- schema constraints

test("schema: tenant-safe composite foreign keys reject cross-organization references", async () => {
  const c = await rawClient();
  try {
    await c.query("INSERT INTO organizations (id, name, slug) VALUES ('org_fk_a','A','fk-a'), ('org_fk_b','B','fk-b')");
    await c.query("INSERT INTO vendors (id, organization_id, vendor) VALUES ('vnd_fk_b', 'org_fk_b', 'B vendor')");
    await assert.rejects(
      c.query("INSERT INTO invoices (id, organization_id, vendor_id, invoice_number, amount, currency, status) VALUES ('inv_fk', 'org_fk_a', 'vnd_fk_b', 'X1', 10, 'INR', 'pending_approval')"),
      (e) => e.code === "23503"
    );
    await assert.rejects(c.query("INSERT INTO payments (id, organization_id, amount, currency, rail, beneficiary_name, beneficiary_account_number) VALUES ('pay_neg','org_fk_a',-1,'INR','ach','x','1')"), (e) => e.code === "23514");
    await assert.rejects(c.query("INSERT INTO payments (id, organization_id, amount, currency, rail, beneficiary_name, beneficiary_account_number, status) VALUES ('pay_bad','org_fk_a',1,'INR','ach','x','1','settled')"), (e) => e.code === "23514");
    await c.query("INSERT INTO idempotency_keys (id, organization_id, scope, key, request_hash, state) VALUES ('i1','org_fk_a','s','k','" + "a".repeat(64) + "','completed')");
    await assert.rejects(c.query("INSERT INTO idempotency_keys (id, organization_id, scope, key, request_hash, state) VALUES ('i2','org_fk_a','s','k','" + "b".repeat(64) + "','completed')"), (e) => e.code === "23505");
    await c.query("INSERT INTO idempotency_keys (id, organization_id, scope, key, request_hash, state) VALUES ('i3','org_fk_b','s','k','" + "b".repeat(64) + "','completed')");
  } finally {
    await c.end();
  }
});

// ---------------------------------------------------------------- backend behaviour

test("backend: tenant guard, identifier allow-list and parameterized search", async () => {
  await assert.rejects(backend.list("vendors", {}), /must be scoped by organization_id/);
  await assert.rejects(backend.find("vendors", { organization_id: "org_fk_b", "vendor; DROP TABLE vendors": "x" }), /Invalid identifier/);
  await assert.rejects(backend.find("vendors", { organization_id: "org_fk_b", no_such_column: 1 }), /Unknown column/);
  await assert.rejects(backend.list("vendors", { organization_id: "org_fk_b" }, { orderBy: { field: "vendor desc; --" } }), /Unknown column|Invalid identifier/);
  await assert.rejects(backend.insert("vendors", { id: "v_x", organization_id: "org_fk_b", vendor: "x", hacked: true }), /Unknown column vendors\.hacked/);
  await backend.insert("vendors", { id: "v_pct", organization_id: "org_fk_b", vendor: "100% Juice" });
  await backend.insert("vendors", { id: "v_plain", organization_id: "org_fk_b", vendor: "1000 Juice" });
  const hits = await backend.page("vendors", { where: { organization_id: "org_fk_b" }, search: { q: "0%", fields: ["vendor"] } });
  assert.deepEqual(hits.data.map((v) => v.id), ["v_pct"], "% must be matched literally");
  assert.equal(typeof hits.data[0].spend, "number");
  assert.match(hits.data[0].created_at, /^\d{4}-\d{2}-\d{2}T.*Z$/);
});

test("backend: transactions roll back on error and afterCommit runs only on commit", async () => {
  const events = [];
  await assert.rejects(backend.transaction(async () => {
    await backend.insert("vendors", { id: "v_rolled_back", organization_id: "org_fk_b", vendor: "temp" });
    backend.afterCommit(() => events.push("rolled-back"));
    throw new Error("boom");
  }), /boom/);
  assert.equal(await backend.find("vendors", { id: "v_rolled_back", organization_id: "org_fk_b" }), null);

  await backend.transaction(async () => {
    await backend.insert("vendors", { id: "v_committed", organization_id: "org_fk_b", vendor: "kept" });
    backend.afterCommit(() => events.push("committed"));
    assert.deepEqual(events, [], "afterCommit must not run before commit");
  });
  assert.deepEqual(events, ["committed"]);

  // An updater that throws leaves the row untouched.
  await assert.rejects(backend.update("vendors", { id: "v_committed", organization_id: "org_fk_b" }, (v) => { v.vendor = "changed"; throw new Error("veto"); }), /veto/);
  assert.equal((await backend.find("vendors", { id: "v_committed", organization_id: "org_fk_b" })).vendor, "kept");
});

test("backend: soft delete sets deleted_at and status", async () => {
  assert.equal(await backend.remove("vendors", { id: "v_committed", organization_id: "org_fk_b" }, { soft: true }), true);
  const row = await backend.find("vendors", { id: "v_committed", organization_id: "org_fk_b" });
  assert.ok(row.deleted_at);
  assert.equal(row.status, "deleted");
});

test("backend: unreachable database fails fast and reports unhealthy", async () => {
  const dead = new PgBackend({ url: "postgres://postgres@127.0.0.1:1/postgres", sslMode: "disable", poolMax: 1, connectionTimeoutMs: 500, statementTimeoutMs: 1000, idleTimeoutMs: 1000 });
  try {
    await assert.rejects(dead.init());
    const health = await dead.health();
    assert.equal(health.ok, false);
  } finally {
    await dead.close();
  }
});

// ---------------------------------------------------------------- JSON -> PostgreSQL import

function snapshot() {
  const t = "2026-11-01T00:00:00.000Z";
  return {
    organizations: [
      { id: "org_imp_a", name: "Imp A", slug: "imp-a", created_at: t, updated_at: t, legacy_field: "ignored" },
      { id: "org_imp_b", name: "Imp B", slug: "imp-b" },
    ],
    users: [
      { id: "usr_imp_a", organization_id: "org_imp_a", email: "Owner@Imp-A.example", password_hash: "x:y", first_name: "O", last_name: "A", role: "admin" },
    ],
    vendors: [
      { id: "vnd_imp_a", organization_id: "org_imp_a", vendor: "Vendor A" },
      { id: "vnd_imp_b", organization_id: "org_imp_b", vendor: "Vendor B" },
    ],
    invoices: [
      { id: "inv_imp_ok", organization_id: "org_imp_a", vendor_id: "vnd_imp_a", invoice_number: "1", amount: 10, currency: "INR", status: "pending_approval" },
      { id: "inv_imp_orphan", organization_id: "org_imp_a", vendor_id: "vnd_1", invoice_number: "2", amount: 10, currency: "INR", status: "pending_approval" },
      { id: "inv_imp_cross", organization_id: "org_imp_a", vendor_id: "vnd_imp_b", invoice_number: "3", amount: 10, currency: "INR", status: "pending_approval" },
    ],
    notification_preferences: [{ user_id: "usr_imp_a", organization_id: "org_imp_a", email: true, in_app: true, slack: false, teams: false, priority_minimum: "Low" }],
    budgets: [{ id: "b1" }],
  };
}

test("import: dry run validates against real constraints and writes nothing", async () => {
  const { importSnapshot } = await import("../src/db/import-json.mjs");
  const data = snapshot();
  const before = structuredClone(data);
  const c = await rawClient();
  try {
    const report = await importSnapshot(c, data, { dryRun: true });
    assert.equal(report.committed, false);
    assert.deepEqual(data, before, "source data must not be mutated");
    assert.equal(report.tables.invoices.inserted, 1);
    const reasons = report.errors.map((e) => `${e.id}:${e.reason}`).sort();
    assert.deepEqual(reasons, ["inv_imp_cross:CROSS_TENANT_REFERENCE:vendor_id", "inv_imp_orphan:ORPHAN_REFERENCE:vendor_id"]);
    assert.deepEqual(report.skipped_collections, { budgets: 1 });
    assert.equal(report.dropped_fields["organizations.legacy_field"], 1);
    assert.equal((await c.query("SELECT count(*)::int AS n FROM organizations WHERE id LIKE 'org_imp_%'")).rows[0].n, 0);
  } finally {
    await c.end();
  }
});

test("import: errors roll back everything by default", async () => {
  const { importSnapshot } = await import("../src/db/import-json.mjs");
  const c = await rawClient();
  try {
    const report = await importSnapshot(c, snapshot());
    assert.equal(report.committed, false);
    assert.equal((await c.query("SELECT count(*)::int AS n FROM organizations WHERE id LIKE 'org_imp_%'")).rows[0].n, 0);
  } finally {
    await c.end();
  }
});

test("import: --null-orphans import commits, preserves ids and tenants, and is idempotent", async () => {
  const { importSnapshot } = await import("../src/db/import-json.mjs");
  const c = await rawClient();
  try {
    const first = await importSnapshot(c, snapshot(), { nullOrphans: true });
    assert.equal(first.error_count, 0, JSON.stringify(first.errors));
    assert.equal(first.committed, true);
    assert.equal(first.nulled_orphans, 2);
    const inv = (await c.query("SELECT id, organization_id, vendor_id FROM invoices WHERE id LIKE 'inv_imp_%' ORDER BY id")).rows;
    assert.deepEqual(inv, [
      { id: "inv_imp_cross", organization_id: "org_imp_a", vendor_id: null },
      { id: "inv_imp_ok", organization_id: "org_imp_a", vendor_id: "vnd_imp_a" },
      { id: "inv_imp_orphan", organization_id: "org_imp_a", vendor_id: null },
    ]);
    assert.equal((await c.query("SELECT email FROM users WHERE id = 'usr_imp_a'")).rows[0].email, "owner@imp-a.example");
    assert.equal((await c.query("SELECT count(*)::int AS n FROM notification_preferences WHERE user_id = 'usr_imp_a'")).rows[0].n, 1);

    const second = await importSnapshot(c, snapshot(), { nullOrphans: true });
    assert.equal(second.committed, true);
    const inserted = Object.values(second.tables).reduce((n, t) => n + t.inserted, 0);
    assert.equal(inserted, 0, "re-running must not insert duplicates");
    assert.equal(second.tables.notification_preferences.already_present, 1);
  } finally {
    await c.end();
  }
});

test("import: repairs known legacy defects deterministically (duplicate slugs, missing correlation ids)", async () => {
  const { importSnapshot } = await import("../src/db/import-json.mjs");
  const legacy = {
    organizations: [
      { id: "org_dup_1", name: "Same Co", slug: "same-co" },
      { id: "org_dup_2", name: "Same Co", slug: "same-co" },
    ],
    audit_logs: [{ id: "aud_legacy_1", organization_id: "org_dup_2", action: "user.login", resource_type: "user" }],
  };
  const c = await rawClient();
  try {
    const report = await importSnapshot(c, legacy);
    assert.equal(report.error_count, 0, JSON.stringify(report.errors));
    assert.equal(report.committed, true);
    assert.equal(report.repairs.slug_renamed, 1);
    assert.equal(report.repairs.correlation_id_backfilled, 1);
    const orgs = (await c.query("SELECT id, name, slug FROM organizations WHERE id LIKE 'org_dup_%' ORDER BY id")).rows;
    assert.equal(orgs[0].slug, "same-co");
    assert.equal(orgs[1].slug, "same-co-org_dup_2");
    assert.equal(orgs[1].name, "Same Co", "names are preserved");
    assert.equal((await c.query("SELECT correlation_id FROM audit_logs WHERE id = 'aud_legacy_1'")).rows[0].correlation_id, "legacy:aud_legacy_1");
    // Re-running stays idempotent and does not rename again.
    const again = await importSnapshot(c, legacy);
    assert.equal(again.tables.organizations.already_present, 2);
    assert.equal(again.tables.organizations.inserted, 0);
  } finally {
    await c.end();
  }
});

test("import: refuses to run against an unmigrated database", async () => {
  const { importSnapshot } = await import("../src/db/import-json.mjs");
  const schema = `unmigrated_${process.pid}`;
  const c = await rawClient(null);
  try {
    await c.query(`CREATE SCHEMA "${schema}"`);
    await c.query(`SET search_path TO "${schema}"`);
    await assert.rejects(importSnapshot(c, snapshot()), /not migrated/);
  } finally {
    // PGlite shares one session across connections, so restore the search_path explicitly.
    await c.query("RESET search_path");
    await c.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await c.end();
  }
});

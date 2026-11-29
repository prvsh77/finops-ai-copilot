// Imports a JSON file-store snapshot into PostgreSQL.
//
//   node apps/api/src/db/import-json.mjs --source <file> [--dry-run] [--report <path>] [--null-orphans]
//
// Safety properties:
//   * The source file is only read; its SHA-256 is checked again at the end to prove it is unchanged.
//   * Everything runs in ONE transaction. Rows are inserted with ON CONFLICT (id) DO NOTHING, so re-runs
//     are idempotent and existing rows are never overwritten. Each row runs under a SAVEPOINT so all
//     problems are collected in a single pass.
//   * Any validation or database error rolls the whole import back (nothing is written) unless
//     --allow-partial is given. --dry-run always rolls back, but still exercises every constraint.
//   * Reports contain ids, field names and error codes only — never record values.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { buildPoolOptions, describeDbError } from "./pg-backend.mjs";
import { loadMigrations } from "./migrate.mjs";

// Insertion order respects foreign keys (parents first).
export const TABLE_ORDER = [
  "organizations", "organization_settings", "users", "sessions", "refresh_tokens", "password_reset_tokens",
  "invitations", "api_keys", "audit_logs", "vendors", "customers", "bank_accounts", "treasury_transfers",
  "invoices", "transactions", "payments", "idempotency_keys", "fraud_alerts", "reports", "documents",
  "ai_conversations", "ai_messages", "notifications", "notification_preferences",
];

// References checked before insertion so problems are reported clearly (and optionally nulled).
// [column, referenced table, nullable]. All are same-organization references except ai_messages.
const RELATIONS = {
  sessions: [["user_id", "users", false]],
  refresh_tokens: [["user_id", "users", false], ["session_id", "sessions", false]],
  password_reset_tokens: [["user_id", "users", false]],
  invitations: [["invited_by", "users", false]],
  treasury_transfers: [["source_account_id", "bank_accounts", false], ["destination_account_id", "bank_accounts", false]],
  invoices: [["vendor_id", "vendors", true], ["customer_id", "customers", true]],
  transactions: [["bank_account_id", "bank_accounts", true], ["vendor_id", "vendors", true], ["customer_id", "customers", true], ["invoice_id", "invoices", true]],
  payments: [["vendor_id", "vendors", true], ["invoice_id", "invoices", true]],
  ai_messages: [["conversation_id", "ai_conversations", false]],
  notifications: [["user_id", "users", false]],
};
const CROSS_TENANT_OK = new Set(["ai_messages"]); // tenant comes from the conversation

const MAX_ERRORS = 1000;

function quote(identifier) {
  if (!/^[a-z_][a-z0-9_]*$/.test(identifier)) throw new Error(`Invalid identifier ${identifier}`);
  return `"${identifier}"`;
}

async function loadCatalog(client) {
  const { rows } = await client.query(
    `SELECT table_name, column_name, data_type, is_nullable, column_default
       FROM information_schema.columns WHERE table_schema = current_schema()`
  );
  const catalog = new Map();
  for (const r of rows) {
    if (!catalog.has(r.table_name)) catalog.set(r.table_name, new Map());
    catalog.get(r.table_name).set(r.column_name, { type: r.data_type, nullable: r.is_nullable === "YES", hasDefault: r.column_default !== null });
  }
  return catalog;
}

async function assertMigrated(client) {
  const files = await loadMigrations();
  const present = (await client.query(`SELECT to_regclass('schema_migrations') IS NOT NULL AS ok`)).rows[0].ok;
  if (!present) throw new Error("Database is not migrated. Run: npm run db:migrate");
  const applied = new Set((await client.query("SELECT version FROM schema_migrations")).rows.map((r) => r.version));
  const pending = files.filter((m) => !applied.has(m.version));
  if (pending.length) throw new Error(`Pending migrations: ${pending.map((m) => m.file).join(", ")}. Run: npm run db:migrate`);
}

/**
 * Normalises one legacy record for its table. Returns { row, dropped[] } or throws a reason string.
 * Known legacy defects are repaired deterministically and counted in report.repairs.
 */
function prepareRow(table, record, columns, repairs) {
  const row = {};
  const dropped = [];
  for (const [key, value] of Object.entries(record)) {
    if (!columns.has(key)) { dropped.push(key); continue; }
    if (value === undefined) continue;
    row[key] = value;
  }
  if (table === "users" && typeof row.email === "string") {
    const normalized = row.email.trim().toLowerCase();
    if (normalized !== row.email) repairs.email_lowercased++;
    row.email = normalized;
  }
  if (table === "audit_logs" && !row.correlation_id && typeof row.id === "string") {
    // The pre-M2 audit service never set correlation_id; mark these entries as legacy.
    row.correlation_id = `legacy:${row.id}`;
    repairs.correlation_id_backfilled++;
  }
  if (table === "notification_preferences" && !row.id) {
    // Legacy preferences had no id; derive a stable one so re-runs stay idempotent.
    row.id = `npref_${createHash("sha256").update(`${row.organization_id}:${row.user_id}`).digest("hex").slice(0, 24)}`;
  }
  if (typeof row.id !== "string" || !row.id) throw "MISSING_ID";
  for (const [name, col] of columns) {
    if (!col.nullable && !col.hasDefault && (row[name] === undefined || row[name] === null)) throw `MISSING_REQUIRED:${name}`;
  }
  return { row, dropped };
}

function toParam(value, col) {
  if (value === null || value === undefined) return null;
  if ((col.type === "jsonb" || col.type === "json")) return JSON.stringify(value);
  return value;
}

/**
 * Runs the import with an already-connected pg client.
 * @returns report object (also describes whether anything was committed)
 */
export async function importSnapshot(client, data, { dryRun = false, nullOrphans = false, allowPartial = false, sourceLabel = "inline" } = {}) {
  await assertMigrated(client);
  const catalog = await loadCatalog(client);
  const report = {
    source: sourceLabel,
    dry_run: dryRun,
    committed: false,
    tables: {},
    skipped_collections: {},
    dropped_fields: {},
    nulled_orphans: 0,
    repairs: { slug_renamed: 0, correlation_id_backfilled: 0, email_lowercased: 0 },
    errors: [],
    error_count: 0,
  };
  const addError = (table, id, reason) => {
    report.error_count++;
    if (report.errors.length < MAX_ERRORS) report.errors.push({ table, id: id ?? null, reason });
    report.tables[table].invalid++;
  };

  for (const [collection, rows] of Object.entries(data)) {
    if (Array.isArray(rows) && rows.length && !TABLE_ORDER.includes(collection)) {
      report.skipped_collections[collection] = rows.length; // collection has no table in the schema
    }
  }

  // Organization slugs are unique, but the file store never enforced it. A colliding slug gets the
  // organization id appended (names are untouched); orgs already in the database are left alone.
  const existingOrgs = new Map((await client.query("SELECT id, slug FROM organizations")).rows.map((r) => [r.id, r.slug]));
  const takenSlugs = new Set(existingOrgs.values());

  // Index of valid ids per table (and their organization) for reference checks.
  const known = new Map(TABLE_ORDER.map((t) => [t, new Map()]));
  const plan = [];
  for (const table of TABLE_ORDER) {
    const records = Array.isArray(data[table]) ? data[table] : [];
    const columns = catalog.get(table);
    report.tables[table] = { source: records.length, inserted: 0, already_present: 0, invalid: 0 };
    if (!columns) {
      if (records.length) report.skipped_collections[table] = records.length;
      continue;
    }
    const seen = new Set();
    for (const record of records) {
      let prepared;
      try {
        prepared = prepareRow(table, record, columns, report.repairs);
      } catch (reason) {
        addError(table, record?.id, String(reason));
        continue;
      }
      const { row, dropped } = prepared;
      for (const f of dropped) report.dropped_fields[`${table}.${f}`] = (report.dropped_fields[`${table}.${f}`] ?? 0) + 1;
      if (seen.has(row.id)) { addError(table, row.id, "DUPLICATE_ID_IN_SOURCE"); continue; }
      if (table === "organizations" && !existingOrgs.has(row.id) && typeof row.slug === "string") {
        if (takenSlugs.has(row.slug)) {
          row.slug = `${row.slug}-${row.id}`.slice(0, 255);
          report.repairs.slug_renamed++;
        }
        takenSlugs.add(row.slug);
      }
      if (columns.has("organization_id") && row.organization_id !== null && row.organization_id !== undefined
          && !known.get("organizations").has(row.organization_id)) {
        addError(table, row.id, "UNKNOWN_ORGANIZATION");
        continue;
      }
      let bad = null;
      for (const [col, ref, nullable] of RELATIONS[table] ?? []) {
        const target = row[col];
        if (target === null || target === undefined) continue;
        const refOrg = known.get(ref).get(target);
        const sameTenant = CROSS_TENANT_OK.has(table) || refOrg === row.organization_id;
        if (refOrg !== undefined && sameTenant) continue;
        if (nullOrphans && nullable) { row[col] = null; report.nulled_orphans++; continue; }
        bad = `${refOrg === undefined ? "ORPHAN_REFERENCE" : "CROSS_TENANT_REFERENCE"}:${col}`;
        break;
      }
      if (bad) { addError(table, row.id, bad); continue; }
      seen.add(row.id);
      known.get(table).set(row.id, table === "organizations" ? row.id : row.organization_id ?? null);
      plan.push({ table, row, columns });
    }
  }

  await client.query("BEGIN");
  try {
    for (const { table, row, columns } of plan) {
      const keys = Object.keys(row);
      const sql = `INSERT INTO ${quote(table)} (${keys.map(quote).join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) ON CONFLICT (id) DO NOTHING`;
      await client.query("SAVEPOINT import_row");
      try {
        const { rowCount } = await client.query(sql, keys.map((k) => toParam(row[k], columns.get(k))));
        await client.query("RELEASE SAVEPOINT import_row");
        if (rowCount) report.tables[table].inserted++;
        else report.tables[table].already_present++;
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT import_row");
        // Message only: pg's `detail` can contain row values.
        addError(table, row.id, `${error.code ?? "DB_ERROR"}:${String(error.message).slice(0, 200)}`);
      }
    }
    const shouldCommit = !dryRun && (report.error_count === 0 || allowPartial);
    await client.query(shouldCommit ? "COMMIT" : "ROLLBACK");
    report.committed = shouldCommit;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
  return report;
}

function parseArgs(argv) {
  const args = { dryRun: false, nullOrphans: false, allowPartial: false, source: null, report: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--null-orphans") args.nullOrphans = true;
    else if (a === "--allow-partial") args.allowPartial = true;
    else if (a === "--source") args.source = argv[++i];
    else if (a === "--report") args.report = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!args.source) throw new Error("--source <path to JSON data file> is required");
  return args;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const sourcePath = resolve(args.source);
    const raw = await readFile(sourcePath);
    const sha256 = createHash("sha256").update(raw).digest("hex");
    const data = JSON.parse(raw.toString("utf8"));

    const { resolveDatabaseConfig } = await import("../config.mjs");
    const dbConfig = resolveDatabaseConfig({ ...process.env, DATA_BACKEND: "postgres" });
    const client = new pg.Client(buildPoolOptions(dbConfig, { url: dbConfig.unpooledUrl }));
    await client.connect();
    let report;
    try {
      report = await importSnapshot(client, data, { ...args, sourceLabel: sourcePath });
    } finally {
      await client.end();
    }
    report.source_sha256 = sha256;
    report.source_unchanged = createHash("sha256").update(await readFile(sourcePath)).digest("hex") === sha256;

    for (const [t, s] of Object.entries(report.tables)) {
      if (s.source) console.log(`${t.padEnd(26)} source=${s.source} inserted=${s.inserted} already_present=${s.already_present} invalid=${s.invalid}`);
    }
    if (Object.keys(report.skipped_collections).length) console.log("Skipped collections (no table):", report.skipped_collections);
    if (Object.keys(report.dropped_fields).length) console.log("Dropped unknown fields:", report.dropped_fields);
    if (report.nulled_orphans) console.log(`Nulled ${report.nulled_orphans} optional orphan reference(s).`);
    const repaired = Object.entries(report.repairs).filter(([, n]) => n);
    if (repaired.length) console.log("Repairs applied:", Object.fromEntries(repaired));
    for (const e of report.errors.slice(0, 20)) console.log(`ERROR ${e.table} ${e.id}: ${e.reason}`);
    if (report.error_count > 20) console.log(`... ${report.error_count - 20} more errors (see report file).`);
    if (args.report) await writeFile(resolve(args.report), JSON.stringify(report, null, 2));
    console.log(report.dry_run ? "DRY RUN: rolled back, nothing written." : report.committed ? "Import committed." : "Import rolled back because of errors; nothing written.");
    console.log(`Source file unchanged: ${report.source_unchanged}`);
    process.exit(report.error_count && !report.dry_run && !args.allowPartial ? 2 : 0);
  } catch (error) {
    console.error(`Import failed: ${describeDbError(error)}`);
    process.exit(1);
  }
}

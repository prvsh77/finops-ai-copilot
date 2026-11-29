import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { buildPoolOptions, describeDbError } from "./pg-backend.mjs";

export const MIGRATIONS_DIR = resolve(fileURLToPath(new URL("../../../../database/migrations", import.meta.url)));
const FILE_PATTERN = /^(\d{5})_([a-z0-9_]+)\.sql$/;
// Arbitrary constant: only one migration runner may hold this advisory lock at a time.
const LOCK_KEY = 4_284_117_301;

export class MigrationError extends Error {}

/** Reads and validates migration files: naming, unique contiguous versions, no transaction control. */
export async function loadMigrations(dir = MIGRATIONS_DIR) {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const migrations = [];
  for (const file of files) {
    const match = FILE_PATTERN.exec(file);
    if (!match) throw new MigrationError(`Invalid migration filename: ${file} (expected NNNNN_name.sql)`);
    const sql = await readFile(join(dir, file), "utf8");
    // The runner owns the transaction; a COMMIT inside a file would break atomicity.
    const stripped = sql.replace(/--.*$/gm, "");
    if (/^\s*(BEGIN|COMMIT|ROLLBACK|START\s+TRANSACTION)\b/im.test(stripped)) {
      throw new MigrationError(`${file} must not contain transaction control statements`);
    }
    migrations.push({
      version: match[1],
      name: match[2],
      file,
      sql,
      checksum: createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex"),
    });
  }
  migrations.forEach((m, i) => {
    const expected = String(i + 1).padStart(5, "0");
    if (m.version !== expected) throw new MigrationError(`Migration versions must be contiguous from 00001; found ${m.file} where ${expected} was expected`);
  });
  return migrations;
}

async function ensureTable(client) {
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    checksum CHAR(64) NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    execution_ms INTEGER NOT NULL
  )`);
}

async function appliedMigrations(client) {
  const exists = await client.query(`SELECT to_regclass('schema_migrations') IS NOT NULL AS present`);
  if (!exists.rows[0].present) return new Map();
  const { rows } = await client.query(`SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version`);
  return new Map(rows.map((r) => [r.version, r]));
}

/** Compares files with the database. Throws if an applied migration was edited or is missing. */
export function plan(migrations, applied) {
  for (const [version, row] of applied) {
    const file = migrations.find((m) => m.version === version);
    if (!file) throw new MigrationError(`Database has migration ${version} (${row.name}) that is missing from ${MIGRATIONS_DIR}`);
    if (file.checksum !== row.checksum.trim()) {
      throw new MigrationError(`Migration ${file.file} was modified after it was applied (checksum mismatch). Write a new migration instead.`);
    }
  }
  return migrations.filter((m) => !applied.has(m.version));
}

/**
 * Applies pending migrations. Each runs in its own transaction and is recorded in
 * schema_migrations in that same transaction, so a failure leaves no partial migration behind.
 */
export async function migrate(client, { dir = MIGRATIONS_DIR, dryRun = false, log = () => {} } = {}) {
  const migrations = await loadMigrations(dir);
  await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
  try {
    await ensureTable(client);
    const pending = plan(migrations, await appliedMigrations(client));
    if (dryRun) return { applied: [], pending: pending.map((m) => m.file) };
    const done = [];
    for (const m of pending) {
      const started = Date.now();
      try {
        await client.query("BEGIN");
        await client.query(m.sql);
        await client.query(
          "INSERT INTO schema_migrations (version, name, checksum, execution_ms) VALUES ($1, $2, $3, $4)",
          [m.version, m.name, m.checksum, Date.now() - started]
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw new MigrationError(`Migration ${m.file} failed and was rolled back: ${describeDbError(error)}`);
      }
      log(`applied ${m.file} (${Date.now() - started} ms)`);
      done.push(m.file);
    }
    return { applied: done, pending: [] };
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
  }
}

export async function status(client, { dir = MIGRATIONS_DIR } = {}) {
  const migrations = await loadMigrations(dir);
  const applied = await appliedMigrations(client);
  const pending = plan(migrations, applied);
  return {
    applied: [...applied.values()].map((r) => ({ version: r.version, name: r.name, applied_at: r.applied_at })),
    pending: pending.map((m) => m.file),
  };
}

// CLI: node apps/api/src/db/migrate.mjs [up|status|validate] [--dry-run]
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const command = process.argv[2] ?? "up";
  const dryRun = process.argv.includes("--dry-run");
  try {
    if (command === "validate") {
      const list = await loadMigrations();
      console.log(`OK: ${list.length} migration files are valid.`);
      process.exit(0);
    }
    const { resolveDatabaseConfig } = await import("../config.mjs");
    const dbConfig = resolveDatabaseConfig({ ...process.env, DATA_BACKEND: "postgres" });
    // Migrations use the direct (unpooled) connection: transaction-mode poolers break advisory locks.
    const client = new pg.Client(buildPoolOptions(dbConfig, { url: dbConfig.unpooledUrl }));
    await client.connect();
    try {
      if (command === "status") {
        const s = await status(client);
        for (const a of s.applied) console.log(`applied  ${a.version}_${a.name}  ${a.applied_at}`);
        for (const p of s.pending) console.log(`pending  ${p}`);
        console.log(`${s.applied.length} applied, ${s.pending.length} pending.`);
      } else if (command === "up") {
        const result = await migrate(client, { dryRun, log: (line) => console.log(line) });
        if (dryRun) console.log(result.pending.length ? `Would apply: ${result.pending.join(", ")}` : "Nothing to apply.");
        else console.log(result.applied.length ? `Applied ${result.applied.length} migration(s).` : "Database is up to date.");
      } else {
        throw new MigrationError(`Unknown command: ${command} (use up, status or validate)`);
      }
    } finally {
      await client.end();
    }
  } catch (error) {
    console.error(error instanceof MigrationError ? error.message : `Migration error: ${describeDbError(error)}`);
    process.exit(1);
  }
}

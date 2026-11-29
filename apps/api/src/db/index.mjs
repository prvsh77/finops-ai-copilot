import { config } from "../config.mjs";
import { JsonBackend } from "./json-backend.mjs";

// Single process-wide data backend, chosen from configuration. There is no runtime fallback:
// if PostgreSQL is selected and unreachable, startup fails instead of silently using the file store.
let backend = null;

export function db() {
  if (!backend) {
    if (config.database.backend === "postgres") {
      throw new Error("PostgreSQL backend not initialised. Call initDb() during startup.");
    }
    backend = new JsonBackend();
  }
  return backend;
}

export async function initDb() {
  if (backend) return backend;
  if (config.database.backend === "postgres") {
    const { PgBackend } = await import("./pg-backend.mjs");
    const pgBackend = new PgBackend(config.database);
    await pgBackend.init(); // throws on connection failure or missing schema
    backend = pgBackend;
  } else {
    backend = new JsonBackend();
    await backend.init();
  }
  return backend;
}

/** Readiness: database reachable and (PostgreSQL) every migration file applied. */
export async function readiness() {
  const current = db();
  const database = await current.health();
  const result = { ready: database.ok, database };
  if (current.kind === "postgres" && database.ok) {
    const { loadMigrations } = await import("./migrate.mjs");
    const files = await loadMigrations();
    const { rows } = await current.query("SELECT version FROM schema_migrations");
    const applied = new Set(rows.map((r) => r.version));
    const pending = files.filter((m) => !applied.has(m.version)).length;
    result.migrations = { applied: applied.size, pending };
    result.ready = pending === 0;
  }
  return result;
}

let closing = null;

/** Idempotent; concurrent callers all wait for the same close to finish. */
export async function closeDb() {
  if (backend) {
    const current = backend;
    backend = null;
    closing = current.close().finally(() => { closing = null; });
  }
  await closing;
}

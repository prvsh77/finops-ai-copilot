import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import pg from "pg";
import { assertIdentifier, assertWhere, isOperatorObject, normalizePage, paginationMeta, QueryError } from "./query.mjs";

const SQL_OPS = { ne: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=" };

// Row values are mapped so API responses are identical to the JSON backend:
// NUMERIC/BIGINT -> number, TIMESTAMPTZ -> ISO-8601 string, DATE -> "YYYY-MM-DD".
// NOTE: NUMERIC -> number is exact for the 2-decimal amounts the app validates (<= 1e12);
// end-to-end decimal handling is milestone M4.
const baseTimestampParser = pg.types.getTypeParser(1184);
const typeOverrides = {
  1700: (v) => Number(v), // numeric
  20: (v) => Number(v), // int8
  1184: (v) => baseTimestampParser(v).toISOString(), // timestamptz
  1114: (v) => new Date(`${v.replace(" ", "T")}Z`).toISOString(), // timestamp (treated as UTC)
  1082: (v) => v, // date
};
const types = {
  getTypeParser(oid, format) {
    return typeOverrides[oid] ?? pg.types.getTypeParser(oid, format);
  },
};

function quote(identifier) {
  return `"${assertIdentifier(identifier)}"`;
}

/** Builds pg.Pool options. The connection string's own sslmode is removed so TLS is controlled here. */
export function buildPoolOptions(dbConfig, { url = dbConfig.url, max = dbConfig.poolMax, schema = process.env.DATABASE_SCHEMA } = {}) {
  if (!url) throw new Error("DATABASE_URL is not configured.");
  const parsed = new URL(url);
  for (const param of ["sslmode", "sslrootcert", "sslcert", "sslkey", "ssl"]) parsed.searchParams.delete(param);
  let ssl = false;
  if (dbConfig.sslMode === "require") {
    ssl = { rejectUnauthorized: true };
    if (dbConfig.caCert) ssl.ca = dbConfig.caCert.includes("BEGIN CERTIFICATE") ? dbConfig.caCert : readFileSync(dbConfig.caCert, "utf8");
  } else if (dbConfig.sslMode === "no-verify") {
    ssl = { rejectUnauthorized: false };
  }
  const options = {
    connectionString: parsed.toString(),
    ssl,
    max,
    connectionTimeoutMillis: dbConfig.connectionTimeoutMs,
    idleTimeoutMillis: dbConfig.idleTimeoutMs,
    // Client-side guard always applies; the server-side statement_timeout is optional (see config).
    query_timeout: (dbConfig.statementTimeoutMs || 15000) + 1000,
    application_name: "finops-ai-copilot-api",
    types,
  };
  if (dbConfig.statementTimeoutMs > 0) options.statement_timeout = dbConfig.statementTimeoutMs;
  if (schema) options.options = `-c search_path=${assertIdentifier(schema)}`;
  return options;
}

/** Error text safe to log: never includes the connection string or credentials. */
export function describeDbError(error) {
  return `${error?.code ?? "DB_ERROR"}: ${String(error?.message ?? error).replace(/postgres(ql)?:\/\/[^\s]+/gi, "[redacted-url]")}`;
}

export class PgBackend {
  constructor(dbConfig, { pool, schema } = {}) {
    this.kind = "postgres";
    this.dbConfig = dbConfig;
    this.pool = pool ?? new pg.Pool(buildPoolOptions(dbConfig, { schema }));
    // An idle client erroring (e.g. server restart) must not crash the process.
    this.pool.on("error", (error) => console.error("PostgreSQL pool error:", describeDbError(error)));
    this.txContext = new AsyncLocalStorage();
    this.columns = new Map(); // table -> Map(column -> data_type)
  }

  async init() {
    await this.refreshCatalog();
    if (!this.columns.size) {
      throw new Error("Database schema not found. Run migrations first: npm run db:migrate");
    }
  }

  async refreshCatalog() {
    const { rows } = await this.pool.query(
      `SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = current_schema()`
    );
    this.columns = new Map();
    for (const r of rows) {
      if (!this.columns.has(r.table_name)) this.columns.set(r.table_name, new Map());
      this.columns.get(r.table_name).set(r.column_name, r.data_type);
    }
  }

  async close() {
    await this.pool.end();
  }

  async health() {
    const started = Date.now();
    try {
      await this.pool.query("SELECT 1");
      return { ok: true, backend: "postgres", latency_ms: Date.now() - started };
    } catch (error) {
      return { ok: false, backend: "postgres", error: error?.code ?? "UNAVAILABLE" };
    }
  }

  inTransaction() {
    return Boolean(this.txContext.getStore());
  }

  /** Runs `fn` after the current transaction commits (dropped on rollback), or now if none. */
  afterCommit(fn) {
    const tx = this.txContext.getStore();
    if (tx) tx.afterCommit.push(fn);
    else this.txContext.exit(fn);
  }

  #client() {
    return this.txContext.getStore()?.client ?? this.pool;
  }

  async query(text, params = []) {
    return this.#client().query(text, params);
  }

  async transaction(fn) {
    if (this.inTransaction()) return fn(); // nested: join the outer transaction
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const tx = { client, afterCommit: [] };
      const result = await this.txContext.run(tx, fn);
      await client.query("COMMIT");
      for (const cb of tx.afterCommit) this.txContext.exit(cb);
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  #table(table) {
    const cols = this.columns.get(table);
    if (!cols) throw new QueryError(`Unknown table: ${table}`);
    return cols;
  }

  #column(table, column) {
    if (!this.#table(table).has(column)) throw new QueryError(`Unknown column ${table}.${column}`);
    return quote(column);
  }

  #value(table, column, value) {
    if (value === undefined) return null;
    const type = this.#table(table).get(column);
    if ((type === "jsonb" || type === "json") && value !== null) return JSON.stringify(value);
    return value;
  }

  #where(table, where, params) {
    const parts = [];
    for (const [field, cond] of Object.entries(where)) {
      const col = this.#column(table, field);
      if (cond === null) { parts.push(`${col} IS NULL`); continue; }
      if (!isOperatorObject(cond)) {
        params.push(this.#value(table, field, cond));
        parts.push(`${col} = $${params.length}`);
        continue;
      }
      for (const [op, target] of Object.entries(cond.conds)) {
        if (op === "in") {
          if (!target.length) { parts.push("FALSE"); continue; }
          params.push(target);
          parts.push(`${col} = ANY($${params.length})`);
        } else if (op === "ne" && target === null) {
          parts.push(`${col} IS NOT NULL`);
        } else if (op === "ne") {
          params.push(this.#value(table, field, target));
          parts.push(`${col} IS DISTINCT FROM $${params.length}`);
        } else {
          params.push(this.#value(table, field, target));
          parts.push(`${col} ${SQL_OPS[op]} $${params.length}`);
        }
      }
    }
    return parts.length ? `WHERE ${parts.join(" AND ")}` : "";
  }

  #orderBy(table, orderBy) {
    if (!orderBy) return "";
    const dir = orderBy.dir === "desc" ? "DESC NULLS LAST" : "ASC NULLS FIRST";
    return `ORDER BY ${this.#column(table, orderBy.field)} ${dir}, "id" ASC`;
  }

  async find(table, where, opts = {}) {
    assertWhere(table, where, opts);
    const params = [];
    const lock = opts.forUpdate && this.inTransaction() ? " FOR UPDATE" : "";
    const { rows } = await this.query(`SELECT * FROM ${quote(table)} ${this.#where(table, where, params)} LIMIT 1${lock}`, params);
    return rows[0] ?? null;
  }

  async list(table, where = {}, opts = {}) {
    assertWhere(table, where, opts);
    const params = [];
    let sql = `SELECT * FROM ${quote(table)} ${this.#where(table, where, params)} ${this.#orderBy(table, opts.orderBy)}`;
    if (opts.limit !== undefined) {
      params.push(opts.limit, opts.offset ?? 0);
      sql += ` LIMIT $${params.length - 1} OFFSET $${params.length}`;
    }
    const { rows } = await this.query(sql, params);
    return rows;
  }

  async page(table, { where = {}, search, orderBy, page, perPage, unscoped } = {}) {
    assertWhere(table, where, { unscoped });
    const p = normalizePage(page, perPage);
    const params = [];
    let whereSql = this.#where(table, where, params);
    if (search?.q) {
      const escaped = String(search.q).replace(/[\\%_]/g, (c) => `\\${c}`);
      params.push(`%${escaped}%`);
      const ors = search.fields.map((f) => `${this.#column(table, f)}::text ILIKE $${params.length}`);
      whereSql += `${whereSql ? " AND" : "WHERE"} (${ors.join(" OR ")})`;
    }
    params.push(p.perPage, (p.page - 1) * p.perPage);
    const { rows } = await this.query(
      `SELECT *, count(*) OVER() AS "__total" FROM ${quote(table)} ${whereSql} ${this.#orderBy(table, orderBy)} LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    let total = rows.length ? Number(rows[0].__total) : 0;
    if (!rows.length && p.page > 1) {
      const countParams = params.slice(0, -2);
      total = Number((await this.query(`SELECT count(*) AS n FROM ${quote(table)} ${whereSql}`, countParams)).rows[0].n);
    }
    for (const r of rows) delete r.__total;
    return { data: rows, pagination: paginationMeta(p.page, p.perPage, total) };
  }

  async insert(table, record) {
    const keys = Object.keys(record).filter((k) => record[k] !== undefined);
    const cols = keys.map((k) => this.#column(table, k));
    const params = keys.map((k) => this.#value(table, k, record[k]));
    const placeholders = keys.map((_, i) => `$${i + 1}`);
    const { rows } = await this.query(
      `INSERT INTO ${quote(table)} (${cols.join(", ")}) VALUES (${placeholders.join(", ")}) RETURNING *`,
      params
    );
    return rows[0];
  }

  /**
   * Locks the first matching row, lets `updater` mutate a copy (it may throw to abort),
   * then writes only the changed columns — all inside one transaction.
   */
  async update(table, where, updater, opts = {}) {
    assertWhere(table, where, opts);
    return this.transaction(async () => {
      const row = await this.find(table, where, { ...opts, forUpdate: true });
      if (!row) return null;
      const draft = structuredClone(row);
      updater(draft);
      const changed = Object.keys(draft).filter((k) => JSON.stringify(draft[k]) !== JSON.stringify(row[k]));
      const cols = this.#table(table);
      const sets = [];
      const params = [];
      for (const k of changed) {
        params.push(this.#value(table, k, draft[k]));
        sets.push(`${this.#column(table, k)} = $${params.length}`);
      }
      if (cols.has("updated_at") && !changed.includes("updated_at")) sets.push(`"updated_at" = now()`);
      if (!sets.length) return row;
      params.push(row.id);
      const { rows } = await this.query(
        `UPDATE ${quote(table)} SET ${sets.join(", ")} WHERE "id" = $${params.length} RETURNING *`,
        params
      );
      return rows[0];
    });
  }

  async updateMany(table, where, patch, opts = {}) {
    assertWhere(table, where, opts);
    const params = [];
    const sets = Object.entries(patch).map(([k, v]) => {
      params.push(this.#value(table, k, v));
      return `${this.#column(table, k)} = $${params.length}`;
    });
    const { rowCount } = await this.query(`UPDATE ${quote(table)} SET ${sets.join(", ")} ${this.#where(table, where, params)}`, params);
    return rowCount;
  }

  async remove(table, where, opts = {}) {
    assertWhere(table, where, opts);
    const params = [];
    const target = `"id" = (SELECT "id" FROM ${quote(table)} ${this.#where(table, where, params)} LIMIT 1)`;
    let sql;
    if (opts.soft) {
      const cols = this.#table(table);
      const sets = [`"deleted_at" = now()`];
      if (cols.has("status")) sets.push(`"status" = 'deleted'`);
      if (cols.has("updated_at")) sets.push(`"updated_at" = now()`);
      sql = `UPDATE ${quote(table)} SET ${sets.join(", ")} WHERE ${target}`;
    } else {
      sql = `DELETE FROM ${quote(table)} WHERE ${target}`;
    }
    const { rowCount } = await this.query(sql, params);
    return rowCount > 0;
  }

  async purge(table, where, opts = {}) {
    assertWhere(table, where, opts);
    const params = [];
    const { rowCount } = await this.query(`DELETE FROM ${quote(table)} ${this.#where(table, where, params)}`, params);
    return rowCount;
  }
}

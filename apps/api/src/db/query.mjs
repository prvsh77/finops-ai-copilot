// Backend-neutral query vocabulary shared by the JSON and PostgreSQL backends.
//
// where: { field: value }            equality with a SCALAR (string, number, boolean); null means IS NULL
//        { field: op.gt(v) }         operators: op.ne, op.gt, op.gte, op.lt, op.lte, op.in([..]), op.range({ gte, lte })
//
// Operators are instances of a private class, so they can only be created by code. A plain object
// (e.g. one parsed from a JSON request body) is rejected instead of being read as an operator —
// this prevents operator injection such as { "conversation_id": { "ne": "x" } }.

export const OPERATORS = new Set(["ne", "gt", "gte", "lt", "lte", "in"]);

class Operator {
  constructor(conds) {
    this.conds = Object.freeze({ ...conds });
    Object.freeze(this);
  }
}

export const op = Object.freeze({
  ne: (v) => new Operator({ ne: v }),
  gt: (v) => new Operator({ gt: v }),
  gte: (v) => new Operator({ gte: v }),
  lt: (v) => new Operator({ lt: v }),
  lte: (v) => new Operator({ lte: v }),
  in: (values) => new Operator({ in: [...values] }),
  /** Inclusive range; either bound may be omitted. */
  range: ({ gte, lte } = {}) => new Operator({ ...(gte !== undefined ? { gte } : {}), ...(lte !== undefined ? { lte } : {}) }),
});

// Tables that hold tenant data. Queries on them must be scoped by organization_id unless the
// caller explicitly opts out with { unscoped: true } (e.g. login by email, token lookups).
export const TENANT_TABLES = new Set([
  "organization_settings", "users", "sessions", "refresh_tokens", "password_reset_tokens",
  "invitations", "api_keys", "audit_logs", "notifications", "notification_preferences",
  "transactions", "invoices", "payments", "bank_accounts", "treasury_transfers", "vendors",
  "customers", "reports", "documents", "ai_conversations", "fraud_alerts", "forecasts",
  "idempotency_keys",
]);

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

export class QueryError extends Error {}

export function assertIdentifier(name) {
  if (typeof name !== "string" || !IDENTIFIER.test(name)) throw new QueryError(`Invalid identifier: ${String(name)}`);
  return name;
}

export function assertWhere(table, where, { unscoped = false } = {}) {
  if (where === null || typeof where !== "object" || Array.isArray(where)) {
    throw new QueryError(`where for ${table} must be a plain object`);
  }
  for (const [field, cond] of Object.entries(where)) {
    assertIdentifier(field);
    if (isOperatorObject(cond)) {
      if (!Object.keys(cond.conds).length) throw new QueryError(`where.${field} has no operator`);
      for (const [name, value] of Object.entries(cond.conds)) {
        if (!OPERATORS.has(name)) throw new QueryError(`Unknown operator ${name} on ${table}.${field}`);
        if (name === "in" ? !value.every(isScalar) : !isScalar(value)) throw new QueryError(`${table}.${field}: operator values must be scalars`);
      }
    } else if (!isScalar(cond)) {
      throw new QueryError(`where.${field} must be a scalar or an op.* operator`);
    }
  }
  if (TENANT_TABLES.has(table) && !unscoped && (where.organization_id === undefined || where.organization_id === null)) {
    throw new QueryError(`Query on tenant table ${table} must be scoped by organization_id`);
  }
}

export function isOperatorObject(cond) {
  return cond instanceof Operator;
}

function isScalar(value) {
  return value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
}

function comparable(a, b) {
  if (typeof a === "number" && typeof b === "number") return [a, b];
  const da = typeof a === "string" ? Date.parse(a) : NaN;
  const db = typeof b === "string" ? Date.parse(b) : NaN;
  if (!Number.isNaN(da) && !Number.isNaN(db) && /^\d{4}-\d{2}-\d{2}/.test(a) && /^\d{4}-\d{2}-\d{2}/.test(b)) return [da, db];
  return [String(a), String(b)];
}

function matchesCondition(value, cond) {
  const v = value ?? null;
  if (cond === null) return v === null;
  if (!isOperatorObject(cond)) return v === cond;
  for (const [name, target] of Object.entries(cond.conds)) {
    if (name === "in") { if (!target.includes(v)) return false; continue; }
    if (name === "ne") { if (target === null ? v === null : v === target) return false; continue; }
    if (v === null) return false;
    const [x, y] = comparable(v, target);
    if (name === "gt" && !(x > y)) return false;
    if (name === "gte" && !(x >= y)) return false;
    if (name === "lt" && !(x < y)) return false;
    if (name === "lte" && !(x <= y)) return false;
  }
  return true;
}

/** In-memory equivalent of the SQL WHERE clause. */
export function matches(record, where) {
  return Object.entries(where).every(([field, cond]) => matchesCondition(record[field], cond));
}

/** In-memory ORDER BY matching PostgreSQL semantics: ASC NULLS FIRST / DESC NULLS LAST. */
export function compareBy(field, dir = "asc") {
  const sign = dir === "desc" ? -1 : 1;
  return (a, b) => {
    const x = a[field] ?? null;
    const y = b[field] ?? null;
    if (x === y) return 0;
    if (x === null) return -sign;
    if (y === null) return sign;
    const [p, q] = comparable(x, y);
    return p < q ? -sign : p > q ? sign : 0;
  };
}

export function matchesSearch(record, search) {
  if (!search?.q) return true;
  const q = String(search.q).toLowerCase();
  return search.fields.some((f) => record[f] !== null && record[f] !== undefined && String(record[f]).toLowerCase().includes(q));
}

export function normalizePage(page, perPage) {
  const p = Math.max(1, Math.floor(Number(page) || 1));
  const pp = Math.min(200, Math.max(1, Math.floor(Number(perPage) || 15)));
  return { page: p, perPage: pp };
}

export function paginationMeta(page, perPage, total) {
  return { page, per_page: perPage, total, total_pages: Math.ceil(total / perPage) };
}

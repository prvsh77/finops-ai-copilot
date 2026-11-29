import { AsyncLocalStorage } from "node:async_hooks";
import { store as defaultStore } from "../store.mjs";
import { assertWhere, compareBy, matches, matchesSearch, normalizePage, paginationMeta } from "./query.mjs";

// File-store backend (development, tests, single-instance deployments).
// Reads return copies so callers behave the same as with PostgreSQL rows: mutating a returned
// object never changes stored data. All writes are serialized through one queue; a transaction
// holds the queue for its whole duration and restores a snapshot if it throws.
export class JsonBackend {
  constructor(store = defaultStore) {
    this.kind = "json";
    this.store = store;
    this.queue = Promise.resolve();
    this.txContext = new AsyncLocalStorage();
  }

  async init() {
    await this.store.load();
  }

  async close() {
    await this.store.saving;
  }

  async health() {
    return { ok: true, backend: "json" };
  }

  #rows(table) {
    const rows = this.store.data[table];
    if (!rows) throw new Error(`Unknown table: ${table}`);
    return rows;
  }

  #exclusive(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  inTransaction() {
    return Boolean(this.txContext.getStore());
  }

  async transaction(fn) {
    await this.store.load();
    if (this.inTransaction()) return fn(); // nested: join the outer transaction
    return this.#exclusive(async () => {
      const snapshot = structuredClone(this.store.data);
      try {
        const tx = { afterCommit: [] };
        const result = await this.txContext.run(tx, fn);
        await this.store.save();
        this.#runAfterCommit(tx.afterCommit);
        return result;
      } catch (error) {
        this.store.data = snapshot;
        throw error;
      }
    });
  }

  /** Runs `fn` after the current transaction commits (dropped on rollback), or now if none. */
  afterCommit(fn) {
    const tx = this.txContext.getStore();
    if (tx) tx.afterCommit.push(fn);
    else this.txContext.exit(fn);
  }

  #runAfterCommit(callbacks) {
    for (const cb of callbacks) this.txContext.exit(cb);
  }

  #write(opts, fn) {
    if (this.inTransaction()) return fn();
    return this.#exclusive(async () => {
      const result = fn();
      await this.store.save();
      return result;
    });
  }

  async find(table, where, opts = {}) {
    assertWhere(table, where, opts);
    await this.store.load();
    const row = this.#rows(table).find((r) => matches(r, where));
    return row ? structuredClone(row) : null;
  }

  async list(table, where = {}, opts = {}) {
    assertWhere(table, where, opts);
    await this.store.load();
    let rows = this.#rows(table).filter((r) => matches(r, where));
    if (opts.orderBy) rows = rows.slice().sort(compareBy(opts.orderBy.field, opts.orderBy.dir));
    if (opts.limit !== undefined) rows = rows.slice(opts.offset ?? 0, (opts.offset ?? 0) + opts.limit);
    return structuredClone(rows);
  }

  async page(table, { where = {}, search, orderBy, page, perPage, unscoped } = {}) {
    assertWhere(table, where, { unscoped });
    await this.store.load();
    const p = normalizePage(page, perPage);
    let rows = this.#rows(table).filter((r) => matches(r, where) && matchesSearch(r, search));
    if (orderBy) rows = rows.slice().sort(compareBy(orderBy.field, orderBy.dir));
    const data = rows.slice((p.page - 1) * p.perPage, p.page * p.perPage);
    return { data: structuredClone(data), pagination: paginationMeta(p.page, p.perPage, rows.length) };
  }

  async insert(table, record, opts = {}) {
    await this.store.load();
    return this.#write(opts, () => {
      const rows = this.#rows(table);
      if (record.id !== undefined && rows.some((r) => r.id === record.id)) {
        throw Object.assign(new Error(`Duplicate id in ${table}`), { code: "23505" });
      }
      const copy = structuredClone(record);
      rows.push(copy);
      return structuredClone(copy);
    });
  }

  async update(table, where, updater, opts = {}) {
    assertWhere(table, where, opts);
    await this.store.load();
    return this.#write(opts, () => {
      const row = this.#rows(table).find((r) => matches(r, where));
      if (!row) return null;
      const draft = structuredClone(row);
      updater(draft); // may throw to abort; the stored row is untouched until it returns
      draft.updated_at = new Date().toISOString();
      Object.assign(row, draft);
      return structuredClone(row);
    });
  }

  async updateMany(table, where, patch, opts = {}) {
    assertWhere(table, where, opts);
    await this.store.load();
    return this.#write(opts, () => {
      let count = 0;
      for (const row of this.#rows(table)) {
        if (matches(row, where)) { Object.assign(row, patch); count++; }
      }
      return count;
    });
  }

  async remove(table, where, opts = {}) {
    assertWhere(table, where, opts);
    await this.store.load();
    return this.#write(opts, () => {
      const rows = this.#rows(table);
      const index = rows.findIndex((r) => matches(r, where));
      if (index === -1) return false;
      const row = rows[index];
      if (opts.soft) {
        row.deleted_at = new Date().toISOString();
        if ("status" in row) row.status = "deleted";
        row.updated_at = row.deleted_at;
      } else {
        rows.splice(index, 1);
      }
      return true;
    });
  }

  /** Deletes rows older than `before` in `field` (used for expiring idempotency keys). */
  async purge(table, where, opts = {}) {
    assertWhere(table, where, opts);
    await this.store.load();
    return this.#write(opts, () => {
      const rows = this.#rows(table);
      const keep = rows.filter((r) => !matches(r, where));
      const removed = rows.length - keep.length;
      this.store.data[table] = keep;
      return removed;
    });
  }
}

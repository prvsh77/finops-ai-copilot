import { db } from "../db/index.mjs";

// Repositories speak a declarative query vocabulary (see db/query.mjs) so the same business
// logic runs on the JSON file store and on PostgreSQL. `where` objects are data, never closures.
// Queries on tenant tables must include organization_id unless { unscoped: true } is passed.
export class BaseRepository {
  constructor(collection) {
    this.collection = collection;
  }

  find(where, opts) {
    return db().find(this.collection, where, opts);
  }

  list(where = {}, opts) {
    return db().list(this.collection, where, opts);
  }

  /** { where, search: { q, fields }, orderBy: { field, dir }, page, perPage } -> { data, pagination } */
  page(spec) {
    return db().page(this.collection, spec);
  }

  insert(record) {
    return db().insert(this.collection, record);
  }

  /** Locks the first matching row and applies `updater(draft)`; throwing inside aborts the change. */
  update(where, updater, opts) {
    return db().update(this.collection, where, updater, opts);
  }

  updateMany(where, patch, opts) {
    return db().updateMany(this.collection, where, patch, opts);
  }

  /** Soft-deletes the first match (sets deleted_at, and status='deleted' where the entity has a status). */
  delete(where, opts = {}) {
    return db().remove(this.collection, where, { soft: true, ...opts });
  }

  purge(where, opts) {
    return db().purge(this.collection, where, opts);
  }

  /** Runs `fn` atomically; repository calls made inside it join the transaction. */
  transaction(fn) {
    return db().transaction(fn);
  }
}

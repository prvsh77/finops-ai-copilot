import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { config } from "./config.mjs";

const initialData = {
  organizations: [],
  organization_settings: [],
  users: [],
  sessions: [],
  refresh_tokens: [],
  password_reset_tokens: [],
  mfa_tokens: [],
  invitations: [],
  api_keys: [],
  audit_logs: [],
  oauth_connections: [],
  rate_limit_events: [],
  notifications: [],
  notification_preferences: [],
  transactions: [],
  invoices: [],
  payments: [],
  bank_accounts: [],
  budgets: [],
  forecasts: [],
  fraud_alerts: [],
  vendors: [],
  customers: [],
  workflows: [],
  rules: [],
  compliance_controls: [],
  compliance_issues: [],
  evidence_files: [],
  reports: [],
  documents: [],
  ai_conversations: [],
  ai_messages: [],
  ai_agent_runs: [],
  treasury_transfers: [],
  idempotency_keys: [],
};

// The in-memory data is the single source of truth for this process. The file is
// read once and every save is serialized and written atomically (temp file + rename),
// so concurrent requests can no longer overwrite each other's changes.
// Single-process only: multi-instance deployments need the PostgreSQL backend.
export class Store {
  constructor(file = config.dataFile) {
    this.file = file;
    this.data = structuredClone(initialData);
    this.loading = null;
    this.saving = Promise.resolve();
  }

  load() {
    this.loading ??= this.#readFromDisk();
    return this.loading;
  }

  async #readFromDisk() {
    await mkdir(dirname(this.file), { recursive: true });
    let text;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await this.save();
      return;
    }
    // A corrupt data file must fail loudly rather than be silently replaced with an empty one.
    this.data = { ...structuredClone(initialData), ...JSON.parse(text) };
  }

  save() {
    const snapshot = JSON.stringify(this.data, null, 2);
    const write = async () => {
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await writeFile(tmp, snapshot);
      await rename(tmp, this.file);
    };
    this.saving = this.saving.then(write, write);
    return this.saving;
  }

  list(collection) {
    return this.data[collection] ?? [];
  }

  insert(collection, record) {
    this.data[collection].push(record);
    return record;
  }

  update(collection, predicate, updater) {
    const item = this.data[collection].find(predicate);
    if (!item) return null;
    updater(item);
    item.updated_at = new Date().toISOString();
    return item;
  }

  find(collection, predicate) {
    return this.data[collection].find(predicate) ?? null;
  }
}

export const store = new Store();

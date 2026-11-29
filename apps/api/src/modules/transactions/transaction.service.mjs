import { transactionRepository } from "./transaction.repository.mjs";
import { conflict, notFound, validationError } from "../../errors.mjs";
import { eventBus } from "../../core/event-bus.mjs";
import { pick } from "../../core/pick.mjs";
import { op } from "../../db/query.mjs";

// Only these fields may be changed through PATCH; id, organization_id, amounts and timestamps are server-owned.
const UPDATABLE = [
  "description", "reference", "category_id", "category_confidence", "vendor_id", "customer_id", "invoice_id",
  "reconciliation_status", "flag_status", "flag_reason", "risk_score", "status", "effective_date",
];

class TransactionService {
  constructor(repo = transactionRepository) {
    this.repo = repo;
  }

  async list(organizationId, filters) {
    return this.repo.listPaginated(organizationId, filters);
  }

  async getById(id, organizationId) {
    const txn = await this.repo.find({ id, organization_id: organizationId, deleted_at: null });
    if (!txn) throw notFound("Transaction not found.");
    return txn;
  }

  async create(organizationId, data) {
    const record = {
      id: `txn_${crypto.randomUUID()}`,
      organization_id: organizationId,
      entity_id: data.entity_id || null,
      bank_account_id: data.bank_account_id || null,
      external_id: data.external_id || null,
      amount: Number(data.amount),
      currency: data.currency || "INR",
      base_currency_amount: Number(data.base_currency_amount ?? data.amount),
      exchange_rate: Number(data.exchange_rate ?? 1),
      posted_date: data.posted_date || new Date().toISOString().split("T")[0],
      effective_date: data.effective_date || new Date().toISOString().split("T")[0],
      description: data.description,
      reference: data.reference || null,
      category_id: data.category_id || null,
      category_confidence: data.category_confidence || null,
      vendor_id: data.vendor_id || null,
      customer_id: data.customer_id || null,
      invoice_id: data.invoice_id || null,
      reconciliation_status: data.reconciliation_status || "unreconciled",
      flag_status: data.flag_status || "none",
      flag_reason: data.flag_reason || null,
      risk_score: Number(data.risk_score ?? 0),
      status: data.status || "posted",
      source: data.source || "manual",
      is_split: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const inserted = await this.repo.insert(record);
    eventBus.publish("transaction.created", inserted);
    return inserted;
  }

  async update(id, organizationId, data) {
    const updated = await this.repo.update(
      { id, organization_id: organizationId },
      (t) => {
        Object.assign(t, pick(data, UPDATABLE));
      }
    );
    if (!updated) throw notFound("Transaction not found.");
    eventBus.publish("transaction.updated", updated);
    return updated;
  }

  async delete(id, organizationId) {
    const ok = await this.repo.delete({ id, organization_id: organizationId });
    if (!ok) throw notFound("Transaction not found.");
    eventBus.publish("transaction.deleted", { id, organizationId });
    return ok;
  }

  async categorize(id, organizationId, categoryId, confidence = 1.0) {
    return this.update(id, organizationId, {
      category_id: categoryId,
      category_confidence: confidence,
    });
  }

  async flag(id, organizationId, flagStatus, reason) {
    return this.update(id, organizationId, {
      flag_status: flagStatus,
      flag_reason: reason,
    });
  }

  async reconcile(id, organizationId, invoiceId) {
    const updated = await this.update(id, organizationId, {
      invoice_id: invoiceId,
      reconciliation_status: "reconciled",
    });
    eventBus.publish("transaction.reconciled", updated);
    return updated;
  }

  // All-or-nothing: a batch containing an external id that already exists (in this organization)
  // or appears twice in the batch is rejected without importing anything.
  async importTransactions(organizationId, list) {
    if (!Array.isArray(list) || !list.length || list.length > 1000) {
      throw validationError([{ field: "transactions", code: "INVALID", message: "transactions must be an array of 1-1000 items." }]);
    }
    const externalIds = list.map((t) => t?.external_id).filter((id) => id !== undefined && id !== null && id !== "");
    const repeated = externalIds.filter((id, i) => externalIds.indexOf(id) !== i);
    if (repeated.length) {
      throw conflict("Duplicate external_id values in the import batch.", [...new Set(repeated)].map((id) => ({ field: "external_id", code: "DUPLICATE", message: String(id) })));
    }
    return this.repo.transaction(async () => {
      if (externalIds.length) {
        const existing = await this.repo.list({ organization_id: organizationId, external_id: op.in(externalIds.map(String)) });
        if (existing.length) {
          throw conflict("Some transactions were already imported.", existing.map((t) => ({ field: "external_id", code: "ALREADY_IMPORTED", message: String(t.external_id) })));
        }
      }
      const imported = [];
      for (const item of list) {
        imported.push(await this.create(organizationId, { ...item, source: "import" }));
      }
      eventBus.publish("transaction.imported", { organizationId, count: imported.length });
      return imported;
    });
  }
}

export const transactionService = new TransactionService();
export default transactionService;

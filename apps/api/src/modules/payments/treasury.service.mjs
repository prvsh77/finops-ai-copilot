import crypto from "node:crypto";
import { bankAccountRepository } from "./bankaccount.repository.mjs";
import { notFound, validationError } from "../../errors.mjs";
import { eventBus } from "../../core/event-bus.mjs";
import { validateAmount } from "./money.mjs";
import { db } from "../../db/index.mjs";

class TreasuryService {
  constructor(repo = bankAccountRepository) {
    this.repo = repo;
  }

  async listAccounts(organizationId) {
    return this.repo.listByOrganization(organizationId);
  }

  async connectAccount(organizationId, data) {
    const record = {
      // Server-generated only: a client-chosen id could collide with another tenant's account.
      id: `acc_${crypto.randomUUID()}`,
      organization_id: organizationId,
      entity_id: data.entity_id || null,
      institution_name: data.institution_name,
      account_type: data.account_type || "checking",
      account_number: data.account_number,
      account_number_hash: crypto.createHash("sha256").update(data.account_number).digest("hex"),
      masked_number: `●●●●${data.account_number.slice(-4)}`,
      routing_number: data.routing_number || null,
      currency: data.currency || "INR",
      balance_current: Number(data.balance_current ?? 0),
      balance_available: Number(data.balance_available ?? data.balance_current ?? 0),
      balance_as_of: new Date().toISOString(),
      status: "active",
      sync_status: "connected",
      sync_provider: "manual",
      is_connection_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const inserted = await this.repo.insert(record);
    eventBus.publish("bank_account.connected", inserted);
    return inserted;
  }

  async transfer(organizationId, sourceId, destId, amount, currency, userId) {
    const amountError = validateAmount(amount);
    if (amountError) throw validationError([{ field: "amount", code: "INVALID_AMOUNT", message: amountError }]);
    if (typeof sourceId !== "string" || typeof destId !== "string") {
      throw validationError([{ field: "source_account_id", code: "INVALID", message: "Account ids must be strings." }]);
    }
    if (sourceId === destId) {
      throw validationError([{ field: "destination_account_id", code: "SAME_ACCOUNT", message: "Source and destination accounts must differ." }]);
    }
    const minorUnits = Math.round(amount * 100);

    // Check, debit, credit and record in one database transaction. Both account rows are locked
    // (FOR UPDATE) in a fixed id order, so concurrent transfers serialize instead of both passing
    // the balance check, and opposite-direction transfers cannot deadlock.
    const txRecord = await this.repo.transaction(async () => {
      const locked = {};
      for (const id of [sourceId, destId].sort()) {
        locked[id] = await this.repo.find({ id, organization_id: organizationId, deleted_at: null }, { forUpdate: true });
      }
      const source = locked[sourceId];
      const dest = locked[destId];
      if (!source || !dest) throw notFound("Source or destination account not found.");
      if (source.currency !== currency || dest.currency !== currency) {
        throw validationError([{ field: "currency", code: "CURRENCY_MISMATCH", message: "Transfer currency must match both accounts' currency." }]);
      }
      // Integer minor units avoid float drift (e.g. 0.1 + 0.2). Full decimal handling arrives with PostgreSQL NUMERIC.
      if (Math.round(Number(source.balance_available) * 100) < minorUnits) {
        throw validationError([{ field: "amount", code: "INSUFFICIENT_FUNDS", message: "Insufficient available balance for transfer." }]);
      }
      const now = new Date().toISOString();
      const move = (id, delta) => this.repo.update({ id, organization_id: organizationId }, (account) => {
        account.balance_current = (Math.round(Number(account.balance_current) * 100) + delta) / 100;
        account.balance_available = (Math.round(Number(account.balance_available) * 100) + delta) / 100;
      });
      await move(sourceId, -minorUnits);
      await move(destId, minorUnits);
      return db().insert("treasury_transfers", {
        id: `trf_${crypto.randomUUID()}`,
        organization_id: organizationId,
        source_account_id: sourceId,
        destination_account_id: destId,
        amount: minorUnits / 100,
        currency,
        status: "settled",
        created_by: userId,
        created_at: now,
      });
    });

    eventBus.publish("treasury.transfer.completed", txRecord);
    return txRecord;
  }

  async getCashPositions(organizationId) {
    const accounts = await this.listAccounts(organizationId);
    const totalCash = accounts.reduce((acc, a) => acc + Number(a.balance_current), 0);

    return {
      total_cash_equivalent: totalCash,
      accounts: accounts.map((a) => ({
        id: a.id,
        institution_name: a.institution_name,
        masked_number: a.masked_number,
        currency: a.currency,
        balance: a.balance_current,
      })),
      timestamp: new Date().toISOString(),
    };
  }
}

export const treasuryService = new TreasuryService();
export default treasuryService;

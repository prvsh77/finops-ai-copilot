import { paymentRepository } from "./payment.repository.mjs";
import { ApiError, notFound, validationError } from "../../errors.mjs";
import { eventBus } from "../../core/event-bus.mjs";
import { isCurrencyCode, validateAmount } from "./money.mjs";

// Allowed status transitions. Anything not listed (e.g. cancelled -> released) is rejected.
const TRANSITIONS = {
  pending: ["held", "released", "cancelled"],
  held: ["released", "cancelled"],
  released: [],
  cancelled: [],
};

function invalidTransition(from, to) {
  return new ApiError(409, "INVALID_STATE_TRANSITION", `Payment cannot move from '${from}' to '${to}'.`);
}

class PaymentService {
  constructor(repo = paymentRepository) {
    this.repo = repo;
  }

  async list(organizationId, filters) {
    return this.repo.listPaginated(organizationId, filters);
  }

  async getById(id, organizationId) {
    const pay = await this.repo.find({ id, organization_id: organizationId, deleted_at: null });
    if (!pay) throw notFound("Payment not found.");
    return pay;
  }

  async create(organizationId, data) {
    const amount = Number(data.amount);
    const details = [];
    const amountError = validateAmount(amount);
    if (amountError) details.push({ field: "amount", code: "INVALID_AMOUNT", message: amountError });
    if (data.currency !== undefined && !isCurrencyCode(data.currency)) {
      details.push({ field: "currency", code: "INVALID_CURRENCY", message: "currency must be a 3-letter ISO 4217 code." });
    }
    if (details.length) throw validationError(details);

    const record = {
      id: `pay_${crypto.randomUUID()}`,
      organization_id: organizationId,
      entity_id: data.entity_id || null,
      batch_id: data.batch_id || null,
      vendor_id: data.vendor_id || null,
      invoice_id: data.invoice_id || null,
      amount,
      currency: data.currency || "INR",
      base_currency_amount: Number(data.base_currency_amount ?? amount),
      exchange_rate: Number(data.exchange_rate ?? 1),
      rail: data.rail || "ach",
      beneficiary_name: data.beneficiary_name,
      beneficiary_account_number: data.beneficiary_account_number,
      beneficiary_routing_number: data.beneficiary_routing_number || null,
      beneficiary_bank_name: data.beneficiary_bank_name || null,
      remittance_advice: data.remittance_advice || null,
      memo: data.memo || null,
      // Status is server-controlled; clients move payments only through the transition endpoints.
      status: "pending",
      dual_control_status: "not_required",
      hold_reason: null,
      hold_released_by: null,
      hold_released_at: null,
      error_message: null,
      retry_count: 0,
      max_retries: 3,
      external_payment_id: null,
      scheduled_date: data.scheduled_date || null,
      released_at: null,
      settled_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const inserted = await this.repo.insert(record);
    eventBus.publish("payment.created", inserted);
    return inserted;
  }

  // Applies `apply` only if the transition is allowed; the check runs inside the
  // synchronous updater so two concurrent requests cannot both transition the payment.
  async transition(id, organizationId, to, apply) {
    const updated = await this.repo.update(
      { id, organization_id: organizationId, deleted_at: null },
      (p) => {
        if (!(TRANSITIONS[p.status] ?? []).includes(to)) throw invalidTransition(p.status, to);
        p.status = to;
        apply(p);
      }
    );
    if (!updated) throw notFound("Payment not found.");
    return updated;
  }

  async hold(id, organizationId, reason, userId) {
    const updated = await this.transition(id, organizationId, "held", (p) => {
      p.hold_reason = reason;
    });
    eventBus.publish("payment.held", { id, organizationId, held_by: userId, reason });
    return updated;
  }

  async release(id, organizationId, userId) {
    const updated = await this.transition(id, organizationId, "released", (p) => {
      const now = new Date().toISOString();
      if (p.hold_reason) {
        p.hold_released_by = userId;
        p.hold_released_at = now;
      }
      p.released_at = now;
    });
    eventBus.publish("payment.released", { id, organizationId, released_by: userId });
    return updated;
  }

  async cancel(id, organizationId, userId) {
    const updated = await this.transition(id, organizationId, "cancelled", () => {});
    eventBus.publish("payment.cancelled", { id, organizationId, cancelled_by: userId });
    return updated;
  }
}

export const paymentService = new PaymentService();
export default paymentService;

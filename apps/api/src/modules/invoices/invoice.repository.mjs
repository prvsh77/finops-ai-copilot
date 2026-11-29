import { BaseRepository } from "../../core/repository.mjs";
import { op } from "../../db/query.mjs";

// sort_by comes from the query string, so only these columns are accepted.
const SORTABLE = new Set(["due_date","invoice_date","amount","ocr_confidence","created_at","invoice_number","status"]);

function rangeFilter(where, field, start, end) {
  if (!start && !end) return;
  where[field] = op.range({ gte: start || undefined, lte: end || undefined });
}

export class InvoiceRepository extends BaseRepository {
  constructor() {
    super("invoices");
  }

  async listPaginated(organizationId, filters = {}) {
    const {
      page = 1, per_page = 15, search, status, type = "ap", po_match_status,
      start_date, end_date, sort_by = "due_date", sort_order = "asc",
    } = filters;
    const where = { organization_id: organizationId, type, deleted_at: null };
    if (status) where.status = status;
    if (po_match_status) where.po_match_status = po_match_status;
    rangeFilter(where, "invoice_date", start_date, end_date);
    return this.page({
      where,
      search: search ? { q: search, fields: ["invoice_number", "po_number", "description", "amount"] } : undefined,
      orderBy: { field: SORTABLE.has(sort_by) ? sort_by : "due_date", dir: sort_order === "desc" ? "desc" : "asc" },
      page,
      perPage: per_page,
    });
  }
}

export const invoiceRepository = new InvoiceRepository();
export default invoiceRepository;

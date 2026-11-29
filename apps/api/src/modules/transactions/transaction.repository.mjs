import { BaseRepository } from "../../core/repository.mjs";
import { op } from "../../db/query.mjs";

// sort_by comes from the query string, so only these columns are accepted.
const SORTABLE = new Set(["posted_date","effective_date","amount","risk_score","created_at","description","status","reconciliation_status"]);

function rangeFilter(where, field, start, end) {
  if (!start && !end) return;
  where[field] = op.range({ gte: start || undefined, lte: end || undefined });
}

export class TransactionRepository extends BaseRepository {
  constructor() {
    super("transactions");
  }

  async listPaginated(organizationId, filters = {}) {
    const {
      page = 1, per_page = 15, search, reconciliation_status, flag_status, category_id, vendor_id,
      start_date, end_date, sort_by = "posted_date", sort_order = "desc",
    } = filters;
    const where = { organization_id: organizationId, deleted_at: null };
    if (reconciliation_status) where.reconciliation_status = reconciliation_status;
    if (flag_status) where.flag_status = flag_status;
    if (category_id) where.category_id = category_id;
    if (vendor_id) where.vendor_id = vendor_id;
    rangeFilter(where, "posted_date", start_date, end_date);
    return this.page({
      where,
      search: search ? { q: search, fields: ["description", "reference", "amount"] } : undefined,
      orderBy: { field: SORTABLE.has(sort_by) ? sort_by : "posted_date", dir: sort_order === "asc" ? "asc" : "desc" },
      page,
      perPage: per_page,
    });
  }
}

export const transactionRepository = new TransactionRepository();
export default transactionRepository;

import { BaseRepository } from "../../core/repository.mjs";

// sort_by comes from the query string, so only these columns are accepted.
const SORTABLE = new Set(["created_at", "amount", "status", "beneficiary_name", "scheduled_date", "released_at"]);

export class PaymentRepository extends BaseRepository {
  constructor() {
    super("payments");
  }

  async listPaginated(organizationId, filters = {}) {
    const { page = 1, per_page = 15, search, status, vendor_id, rail, sort_by = "created_at", sort_order = "desc" } = filters;
    const where = { organization_id: organizationId, deleted_at: null };
    if (status) where.status = status;
    if (vendor_id) where.vendor_id = vendor_id;
    if (rail) where.rail = rail;
    return this.page({
      where,
      search: search ? { q: search, fields: ["beneficiary_name", "rail", "status", "amount"] } : undefined,
      orderBy: { field: SORTABLE.has(sort_by) ? sort_by : "created_at", dir: sort_order === "asc" ? "asc" : "desc" },
      page,
      perPage: per_page,
    });
  }
}

export const paymentRepository = new PaymentRepository();
export default paymentRepository;

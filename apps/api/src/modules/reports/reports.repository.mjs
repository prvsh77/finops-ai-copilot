import { BaseRepository } from "../../core/repository.mjs";

export class ReportRepository extends BaseRepository {
  constructor() {
    super("reports");
  }

  async listByOrg(organizationId) {
    return this.list({ organization_id: organizationId, deleted_at: null }, { orderBy: { field: "created_at", dir: "desc" } });
  }
}

export const reportRepository = new ReportRepository();
export default reportRepository;

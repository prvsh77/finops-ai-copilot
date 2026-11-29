import { BaseRepository } from "../../core/repository.mjs";

export class AuditRepository extends BaseRepository {
  constructor() {
    super("audit_logs");
  }

  async listByOrganization(organizationId) {
    return this.list({ organization_id: organizationId }, { orderBy: { field: "created_at", dir: "desc" } });
  }
}

export const auditRepository = new AuditRepository();
export default auditRepository;

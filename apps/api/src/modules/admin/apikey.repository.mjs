import { BaseRepository } from "../../core/repository.mjs";

export class ApiKeyRepository extends BaseRepository {
  constructor() {
    super("api_keys");
  }

  // Unscoped by design: the key itself identifies the tenant.
  async findActiveByHash(hash) {
    return this.find({ key_hash: hash, status: "active" }, { unscoped: true });
  }

  async listByOrganization(organizationId) {
    return this.list({ organization_id: organizationId }, { orderBy: { field: "created_at", dir: "desc" } });
  }
}

export const apiKeyRepository = new ApiKeyRepository();
export default apiKeyRepository;

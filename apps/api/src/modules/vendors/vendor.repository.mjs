import { BaseRepository } from "../../core/repository.mjs";

export class VendorRepository extends BaseRepository {
  constructor() {
    super("vendors");
  }

  async listByOrganization(organizationId) {
    return this.list({ organization_id: organizationId, deleted_at: null });
  }
}

export const vendorRepository = new VendorRepository();
export default vendorRepository;

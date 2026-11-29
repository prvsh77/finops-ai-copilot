import { BaseRepository } from "../../core/repository.mjs";

export class CustomerRepository extends BaseRepository {
  constructor() {
    super("customers");
  }

  async listByOrganization(organizationId) {
    return this.list({ organization_id: organizationId, deleted_at: null });
  }
}

export const customerRepository = new CustomerRepository();
export default customerRepository;

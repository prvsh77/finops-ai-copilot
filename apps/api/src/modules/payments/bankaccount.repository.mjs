import { BaseRepository } from "../../core/repository.mjs";

export class BankAccountRepository extends BaseRepository {
  constructor() {
    super("bank_accounts");
  }

  async listByOrganization(organizationId) {
    return this.list({ organization_id: organizationId, deleted_at: null }, { orderBy: { field: "created_at", dir: "asc" } });
  }
}

export const bankAccountRepository = new BankAccountRepository();
export default bankAccountRepository;

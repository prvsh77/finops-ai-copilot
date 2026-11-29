import { BaseRepository } from "../../core/repository.mjs";

export class DocumentRepository extends BaseRepository {
  constructor() {
    super("documents");
  }

  async listByOrg(organizationId) {
    return this.list({ organization_id: organizationId, deleted_at: null });
  }
}

export const documentRepository = new DocumentRepository();
export default documentRepository;

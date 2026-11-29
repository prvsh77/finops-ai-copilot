import { BaseRepository } from "../../core/repository.mjs";
import { db } from "../../db/index.mjs";

export class OrganizationRepository extends BaseRepository {
  constructor() {
    super("organizations");
  }

  async findActiveById(id) {
    return this.find({ id, deleted_at: null });
  }

  async findSettings(organizationId) {
    return db().find("organization_settings", { organization_id: organizationId });
  }

  async createSettings(settingsRecord) {
    return db().insert("organization_settings", settingsRecord);
  }
}

export const organizationRepository = new OrganizationRepository();
export default organizationRepository;

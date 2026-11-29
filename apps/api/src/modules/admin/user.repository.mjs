import { BaseRepository } from "../../core/repository.mjs";
import { normalizeEmail } from "../../../../../packages/shared/src/contracts.mjs";

export class UserRepository extends BaseRepository {
  constructor() {
    super("users");
  }

  // Unscoped by design: login identifies the tenant from the (globally unique) email.
  async findByEmail(email) {
    return this.find({ email: normalizeEmail(email), deleted_at: null }, { unscoped: true });
  }

  // Unscoped by design: used to resolve the authenticated principal from a verified token.
  async findActiveById(id) {
    return this.find({ id, status: "active", deleted_at: null }, { unscoped: true });
  }

  async listByOrganization(organizationId) {
    return this.list({ organization_id: organizationId, deleted_at: null }, { orderBy: { field: "created_at", dir: "asc" } });
  }
}

export const userRepository = new UserRepository();
export default userRepository;

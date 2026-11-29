import { BaseRepository } from "../../core/repository.mjs";
import { db } from "../../db/index.mjs";

export class NotificationRepository extends BaseRepository {
  constructor() {
    super("notifications");
  }

  async listByUser(userId, organizationId) {
    return this.list({ user_id: userId, organization_id: organizationId }, { orderBy: { field: "created_at", dir: "desc" } });
  }

  async findPreference(userId, organizationId) {
    return db().find("notification_preferences", { user_id: userId, organization_id: organizationId });
  }

  async savePreference(prefRecord) {
    return db().transaction(async () => {
      const where = { user_id: prefRecord.user_id, organization_id: prefRecord.organization_id };
      const existing = await db().find("notification_preferences", where, { forUpdate: true });
      if (existing) {
        return db().update("notification_preferences", where, (p) => Object.assign(p, prefRecord));
      }
      return db().insert("notification_preferences", { id: "npref_" + crypto.randomUUID(), ...prefRecord });
    });
  }
}

export const notificationRepository = new NotificationRepository();
export default notificationRepository;

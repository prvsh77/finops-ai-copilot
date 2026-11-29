import { BaseRepository } from "../../core/repository.mjs";

export class AiConversationRepository extends BaseRepository {
  constructor() {
    super("ai_conversations");
  }

  async listByOrg(organizationId) {
    return this.list({ organization_id: organizationId, deleted_at: null });
  }
}

export const aiConversationRepository = new AiConversationRepository();
export default aiConversationRepository;

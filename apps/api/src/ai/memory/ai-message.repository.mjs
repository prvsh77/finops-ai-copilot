import { BaseRepository } from "../../core/repository.mjs";

export class AiMessageRepository extends BaseRepository {
  constructor() {
    super("ai_messages");
  }

  // Callers must have verified the conversation belongs to the tenant (memoryService.getConversation).
  async listByConversation(conversationId) {
    return this.list({ conversation_id: conversationId }, { orderBy: { field: "created_at", dir: "asc" } });
  }
}

export const aiMessageRepository = new AiMessageRepository();
export default aiMessageRepository;

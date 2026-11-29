import { BaseRepository } from "../../core/repository.mjs";
import { db } from "../../db/index.mjs";
import { op } from "../../db/query.mjs";

// Session and token lookups are unscoped by design: the token hash or session id is the
// credential and identifies the tenant. Each method is atomic.
export class SessionRepository extends BaseRepository {
  constructor() {
    super("sessions");
  }

  async listActiveByUser(userId, organizationId) {
    return this.list(
      { user_id: userId, organization_id: organizationId, revoked_at: null, expires_at: op.gt(new Date().toISOString()) },
      { orderBy: { field: "created_at", dir: "desc" } }
    );
  }

  /** Live session for an access token, or null. */
  async findLiveByJti(jti, userId) {
    return this.find(
      { access_jti: jti, user_id: userId, revoked_at: null, expires_at: op.gt(new Date().toISOString()) },
      { unscoped: true }
    );
  }

  async findLiveById(sessionId) {
    return this.find({ id: sessionId, revoked_at: null }, { unscoped: true });
  }

  async findForUser(sessionId, userId) {
    return this.find({ id: sessionId, user_id: userId }, { unscoped: true });
  }

  async rotateAccessJti(sessionId, accessJti) {
    return this.update({ id: sessionId }, (s) => { s.access_jti = accessJti; }, { unscoped: true });
  }

  /**
   * Atomically revokes a refresh token and returns it.
   * status: "rotated" (was valid), "reused" (already revoked — likely theft), "missing".
   */
  async consumeRefreshToken(tokenHash) {
    return db().transaction(async () => {
      const row = await db().find("refresh_tokens", { token_hash: tokenHash }, { unscoped: true, forUpdate: true });
      if (!row) return { status: "missing" };
      if (row.revoked_at) return { status: "reused", row };
      const updated = await db().update("refresh_tokens", { id: row.id }, (rt) => { rt.revoked_at = new Date().toISOString(); }, { unscoped: true });
      return { status: "rotated", row: updated };
    });
  }

  /** Revokes the given session (or all of a user's sessions) and their refresh tokens. */
  async revokeSessions({ sessionId = null, userId = null }) {
    const now = new Date().toISOString();
    const by = sessionId ? { id: sessionId } : { user_id: userId };
    const tokensBy = sessionId ? { session_id: sessionId } : { user_id: userId };
    return db().transaction(async () => {
      await db().updateMany("sessions", { ...by, revoked_at: null }, { revoked_at: now, updated_at: now }, { unscoped: true });
      await db().updateMany("refresh_tokens", { ...tokensBy, revoked_at: null }, { revoked_at: now }, { unscoped: true });
    });
  }

  async createRefreshToken(rtRecord) {
    return db().insert("refresh_tokens", rtRecord);
  }

  async createResetToken(rstRecord) {
    return db().insert("password_reset_tokens", rstRecord);
  }

  /** Atomically marks an unused, unexpired reset token as used and returns it (or null). */
  async consumeResetToken(tokenHash) {
    return db().transaction(async () => {
      const row = await db().find("password_reset_tokens", { token_hash: tokenHash, used_at: null }, { unscoped: true, forUpdate: true });
      if (!row || new Date(row.expires_at).getTime() < Date.now()) return null;
      return db().update("password_reset_tokens", { id: row.id }, (r) => { r.used_at = new Date().toISOString(); }, { unscoped: true });
    });
  }
}

export const sessionRepository = new SessionRepository();

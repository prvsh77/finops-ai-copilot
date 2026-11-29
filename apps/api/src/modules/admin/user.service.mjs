import { userRepository } from "./user.repository.mjs";
import { auditService } from "./audit.service.mjs";

class UserService {
  constructor(repo = userRepository) {
    this.repo = repo;
  }

  // Lookups by id are unscoped: ids come from verified tokens, and admin routes check the
  // target's organization before acting (admin.routes.mjs#getUserInOrg).
  async getById(id) {
    return this.repo.find({ id, deleted_at: null }, { unscoped: true });
  }

  async getActiveById(id) {
    return this.repo.findActiveById(id);
  }

  async getByEmail(email) {
    return this.repo.findByEmail(email);
  }

  async list(organizationId) {
    return this.repo.listByOrganization(organizationId);
  }

  async create(userRecord) {
    return this.repo.insert(userRecord);
  }

  async update(id, updater, req, actorId) {
    const user = await this.repo.update({ id }, updater, { unscoped: true });
    if (user) {
      await auditService.log({
        req,
        actorId,
        organizationId: user.organization_id,
        action: "user.updated",
        resourceType: "user",
        resourceId: user.id,
        newValues: { role: user.role, status: user.status },
      });
    }
    return user;
  }

  async delete(id, req, actorId) {
    const user = await this.repo.find({ id }, { unscoped: true });
    if (!user) return false;
    const ok = await this.repo.delete({ id, organization_id: user.organization_id });
    if (ok) {
      await auditService.log({
        req,
        actorId,
        organizationId: user.organization_id,
        action: "user.deleted",
        resourceType: "user",
        resourceId: user.id,
      });
    }
    return ok;
  }

  /** Atomically records a used TOTP time step; returns false if it was already used (replay). */
  async consumeMfaCounter(userId, counter) {
    let accepted = false;
    await this.repo.update({ id: userId }, (u) => {
      if ((u.mfa_last_counter ?? -1) >= counter) return; // replay: leave the row unchanged
      u.mfa_last_counter = counter;
      accepted = true;
    }, { unscoped: true });
    return accepted;
  }

  async incrementFailedLogins(user) {
    return this.repo.update({ id: user.id }, (u) => {
      u.failed_login_attempts += 1;
      if (u.failed_login_attempts >= 5) {
        u.locked_until = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      }
    }, { unscoped: true });
  }

  async resetFailedLogins(user) {
    return this.repo.update({ id: user.id }, (u) => {
      u.failed_login_attempts = 0;
      u.locked_until = null;
    }, { unscoped: true });
  }
}

export const userService = new UserService();
export default userService;

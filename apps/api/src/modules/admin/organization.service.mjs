import { organizationRepository } from "./organization.repository.mjs";
import { auditService } from "./audit.service.mjs";
import { validationError } from "../../errors.mjs";

// Mirrors the database constraints so bad input is a 400, not a constraint-violation 500.
function validateOrganizationFields(data) {
  const details = [];
  if (data.name !== undefined && (typeof data.name !== "string" || !data.name.trim() || data.name.length > 255)) {
    details.push({ field: "name", code: "INVALID", message: "name must be 1-255 characters." });
  }
  if (data.base_currency !== undefined && !/^[A-Z]{3}$/.test(String(data.base_currency))) {
    details.push({ field: "base_currency", code: "INVALID", message: "base_currency must be a 3-letter ISO 4217 code." });
  }
  if (data.timezone !== undefined && (typeof data.timezone !== "string" || !data.timezone || data.timezone.length > 128)) {
    details.push({ field: "timezone", code: "INVALID", message: "timezone must be 1-128 characters." });
  }
  if (data.fiscal_year_start_month !== undefined && !(Number.isInteger(data.fiscal_year_start_month) && data.fiscal_year_start_month >= 1 && data.fiscal_year_start_month <= 12)) {
    details.push({ field: "fiscal_year_start_month", code: "INVALID", message: "fiscal_year_start_month must be an integer 1-12." });
  }
  if (data.mfa_enforced !== undefined && typeof data.mfa_enforced !== "boolean") {
    details.push({ field: "mfa_enforced", code: "INVALID", message: "mfa_enforced must be a boolean." });
  }
  if (details.length) throw validationError(details);
}

class OrganizationService {
  constructor(repo = organizationRepository) {
    this.repo = repo;
  }

  async getById(id) {
    return this.repo.findActiveById(id);
  }

  async getSettings(organizationId) {
    return this.repo.findSettings(organizationId);
  }

  /** URL slug from the company name, suffixed when taken (slugs are unique). */
  async uniqueSlug(name) {
    const base = String(name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "").slice(0, 60) || "org";
    if (!(await this.repo.find({ slug: base }))) return base;
    return `${base}-${crypto.randomUUID().slice(0, 8)}`;
  }

  async create(orgRecord) {
    return this.repo.transaction(async () => {
      const org = await this.repo.insert(orgRecord);
      await this.repo.createSettings({
        id: `set_${crypto.randomUUID()}`,
        organization_id: org.id,
        security: { require_mfa: false, session_timeout_minutes: 60, password_min_length: 12 },
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      return org;
    });
  }

  async update(id, data, req, actorId) {
    validateOrganizationFields(data);
    const oldOrg = await this.repo.findActiveById(id);
    const updated = await this.repo.update({ id }, (org) => {
      for (const field of ["name", "base_currency", "timezone", "fiscal_year_start_month", "mfa_enforced"]) {
        if (data[field] !== undefined) org[field] = data[field];
      }
    });

    if (updated) {
      await auditService.log({
        req,
        actorId,
        organizationId: id,
        action: "organization.updated",
        resourceType: "organization",
        resourceId: id,
        oldValues: oldOrg,
        newValues: updated,
      });
    }
    return updated;
  }

  async completeOnboarding(id, data, req, actorId) {
    validateOrganizationFields(data);
    const updated = await this.repo.update({ id }, (org) => {
      org.onboarding_completed = true;
      org.base_currency = data.base_currency ?? org.base_currency;
      org.timezone = data.timezone ?? org.timezone;
      org.fiscal_year_start_month = data.fiscal_year_start_month ?? org.fiscal_year_start_month;
    });

    if (updated) {
      await auditService.log({
        req,
        actorId,
        organizationId: id,
        action: "organization.onboarded",
        resourceType: "organization",
        resourceId: id,
      });
    }
    return updated;
  }
}

export const organizationService = new OrganizationService();
export default organizationService;

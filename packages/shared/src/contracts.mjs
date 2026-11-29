const FINANCE_READ = [
  "transactions:read",
  "invoices:read",
  "payments:read",
  "treasury:read",
  "vendors:read",
  "customers:read",
  "reports:read",
  "intelligence:read",
  "ai:use",
];

const ADMIN_PERMISSIONS = [
  "organization:read",
  "organization:write",
  "users:read",
  "users:write",
  "users:invite",
  "api_keys:read",
  "api_keys:write",
  "audit:read",
  "dashboard:read",
  ...FINANCE_READ,
  "transactions:write",
  "invoices:write",
  "invoices:approve",
  "payments:write",
  "payments:approve",
  "treasury:write",
  "vendors:write",
  "customers:write",
  "reports:write",
  "intelligence:write",
];

// Roles a tenant admin may assign. super_admin is a platform role and is never assignable through the API.
export const roles = {
  super_admin: ["*"],
  admin: ADMIN_PERMISSIONS,
  finance_manager: [
    "organization:read", "users:read", "dashboard:read", "audit:read",
    ...FINANCE_READ,
    "transactions:write", "invoices:write", "invoices:approve",
    "payments:write", "payments:approve", "treasury:write",
    "vendors:write", "customers:write", "reports:write", "intelligence:write",
  ],
  accountant: [
    "organization:read", "dashboard:read",
    ...FINANCE_READ,
    "transactions:write", "invoices:write", "payments:write",
    "vendors:write", "customers:write", "reports:write",
  ],
  auditor: ["organization:read", "audit:read", "dashboard:read", ...FINANCE_READ],
  developer: ["organization:read", "api_keys:read", "api_keys:write", "dashboard:read"],
  executive_viewer: ["organization:read", "dashboard:read", ...FINANCE_READ],
};

export const assignableRoles = Object.keys(roles).filter((role) => role !== "super_admin");

/** Every concrete permission string (excludes the "*" wildcard). Used to validate API key scopes. */
export const allPermissions = Object.freeze([...new Set(ADMIN_PERMISSIONS)]);

export const publicPaths = new Set([
  "GET /api/v1/health",
  "GET /api/v1/openapi.json",
  "POST /api/v1/auth/login",
  "POST /api/v1/auth/register",
  "POST /api/v1/auth/refresh",
  "POST /api/v1/auth/forgot-password",
  "POST /api/v1/auth/reset-password",
  "POST /api/v1/auth/mfa/verify",
  "GET /api/v1/auth/oauth/:provider",
]);

export const permissions = Object.freeze({
  readOrganization: "organization:read",
  writeOrganization: "organization:write",
  readUsers: "users:read",
  writeUsers: "users:write",
  inviteUsers: "users:invite",
  readApiKeys: "api_keys:read",
  writeApiKeys: "api_keys:write",
  readAudit: "audit:read",
  readDashboard: "dashboard:read",
  readTransactions: "transactions:read",
  writeTransactions: "transactions:write",
  readInvoices: "invoices:read",
  writeInvoices: "invoices:write",
  approveInvoices: "invoices:approve",
  readPayments: "payments:read",
  writePayments: "payments:write",
  approvePayments: "payments:approve",
  readTreasury: "treasury:read",
  writeTreasury: "treasury:write",
  readVendors: "vendors:read",
  writeVendors: "vendors:write",
  readCustomers: "customers:read",
  writeCustomers: "customers:write",
  readReports: "reports:read",
  writeReports: "reports:write",
  readIntelligence: "intelligence:read",
  writeIntelligence: "intelligence:write",
  useAi: "ai:use",
});

export function hasPermission(role, permission) {
  const granted = roles[role] ?? [];
  return granted.includes("*") || granted.includes(permission);
}

export function normalizeEmail(email) {
  return String(email ?? "").trim().toLowerCase();
}

export function assertRequired(payload, fields) {
  const details = [];
  for (const field of fields) {
    if (payload[field] === undefined || payload[field] === null || payload[field] === "") {
      details.push({ field, code: "REQUIRED", message: `${field} is required` });
    }
  }
  return details;
}

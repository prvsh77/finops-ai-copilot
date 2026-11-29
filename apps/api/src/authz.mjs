import { forbidden, unauthorized } from "./errors.mjs";

/**
 * Checks the permissions resolved for this request in server.mjs#authenticate:
 * the user's *current* role grants (not the ones baked into the JWT), or an API key's scopes.
 */
export function requirePermission(req, permission) {
  if (!req.user) throw unauthorized();
  const granted = req.user.permissions ?? [];
  if (!granted.includes("*") && !granted.includes(permission)) throw forbidden();
}

const SENSITIVE_USER_FIELDS = ["password_hash", "mfa_secret", "mfa_last_counter", "failed_login_attempts", "locked_until"];

/** Returns a copy safe to send to clients. Never mutate store records to hide fields. */
export function publicUser(user) {
  if (!user) return user;
  const copy = { ...user };
  for (const field of SENSITIVE_USER_FIELDS) delete copy[field];
  return copy;
}

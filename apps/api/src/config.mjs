import { randomBytes } from "node:crypto";
import { resolve } from "node:path";

const env = process.env.NODE_ENV ?? "development";

function resolveJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (env === "production" && (!secret || secret.length < 32)) {
    throw new Error("JWT_SECRET must be set to at least 32 characters in production.");
  }
  return secret ?? "dev-only-change-me-finops-ai-copilot";
}

const SSL_MODES = ["require", "no-verify", "disable"];

// Exported for tests; reads only the env object it is given.
export function resolveDatabaseConfig(e = process.env, nodeEnv = env) {
  const url = e.DATABASE_URL || null;
  const explicit = e.DATA_BACKEND || null;
  if (explicit && !["json", "postgres"].includes(explicit)) {
    throw new Error("DATA_BACKEND must be 'json' or 'postgres'.");
  }
  const backend = explicit ?? (url ? "postgres" : "json");
  if (backend === "postgres" && !url) throw new Error("DATA_BACKEND=postgres requires DATABASE_URL.");
  // Never fall back to the file store in production by accident: it must be chosen explicitly.
  if (nodeEnv === "production" && backend === "json" && explicit !== "json") {
    throw new Error("Production requires DATABASE_URL (PostgreSQL). Set DATA_BACKEND=json only to deliberately run the single-instance file store.");
  }
  const sslMode = e.DATABASE_SSL_MODE || (nodeEnv === "production" ? "require" : "disable");
  if (!SSL_MODES.includes(sslMode)) throw new Error(`DATABASE_SSL_MODE must be one of: ${SSL_MODES.join(", ")}.`);
  if (nodeEnv === "production" && backend === "postgres" && sslMode === "disable") {
    throw new Error("DATABASE_SSL_MODE=disable is not allowed in production.");
  }
  const int = (name, fallback, min, max) => {
    const raw = e[name];
    if (raw === undefined || raw === "") return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer between ${min} and ${max}.`);
    return n;
  };
  return {
    backend,
    url,
    unpooledUrl: e.DATABASE_URL_UNPOOLED || url,
    sslMode,
    caCert: e.DATABASE_CA_CERT || null,
    poolMax: int("DATABASE_POOL_MAX", 10, 1, 100),
    connectionTimeoutMs: int("DATABASE_CONNECT_TIMEOUT_MS", 5000, 100, 60000),
    // 0 = do not send statement_timeout as a startup parameter (some connection poolers reject it).
    statementTimeoutMs: int("DATABASE_STATEMENT_TIMEOUT_MS", 15000, 0, 600000),
    idleTimeoutMs: int("DATABASE_IDLE_TIMEOUT_MS", 30000, 1000, 600000),
  };
}

export const config = {
  env,
  port: Number(process.env.API_PORT ?? process.env.PORT ?? 8080),
  dataFile: process.env.API_DATA_FILE ?? resolve("apps/api/storage/dev-data.json"),
  database: resolveDatabaseConfig(),
  jwtSecret: resolveJwtSecret(),
  accessTokenSeconds: Number(process.env.ACCESS_TOKEN_SECONDS ?? 3600),
  refreshTokenSeconds: Number(process.env.REFRESH_TOKEN_SECONDS ?? 60 * 60 * 24 * 30),
  resetTokenSeconds: Number(process.env.RESET_TOKEN_SECONDS ?? 60 * 30),
  mfaTokenSeconds: Number(process.env.MFA_TOKEN_SECONDS ?? 60 * 5),
  corsOrigin: process.env.CORS_ORIGIN ?? "http://localhost:5173",
  systemUserId: "system",
  instanceId: randomBytes(6).toString("hex"),
};

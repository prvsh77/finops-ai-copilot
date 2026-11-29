import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { normalizeEmail, roles } from "../../../packages/shared/src/contracts.mjs";
import { config } from "./config.mjs";
import { handleError, readJson } from "./http.mjs";
import { route } from "./routes.mjs";
import { hashSecret, verifyToken } from "./security.mjs";
import { unauthorized } from "./errors.mjs";
import { closeDb, initDb } from "./db/index.mjs";
import { describeDbError } from "./db/pg-backend.mjs";
import { sessionRepository } from "./modules/auth/session.repository.mjs";
import { userRepository } from "./modules/admin/user.repository.mjs";
import { apiKeyRepository } from "./modules/admin/apikey.repository.mjs";

const API_KEY_TOUCH_INTERVAL_MS = 60_000;

async function authenticate(req) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  if (!token) return;

  const jwtPayload = verifyToken(token);
  if (jwtPayload?.token_type === "access") {
    // A token is only valid while its session is live: this is what makes logout,
    // session revocation and password reset take effect immediately.
    const session = await sessionRepository.findLiveByJti(jwtPayload.jti, jwtPayload.sub);
    if (!session) throw unauthorized();
    const user = await userRepository.findActiveById(jwtPayload.sub);
    if (!user) throw unauthorized();
    req.user = {
      id: user.id,
      email: normalizeEmail(user.email),
      organization_id: user.organization_id,
      role: user.role,
      // Resolved from the current role so role changes apply without waiting for token expiry.
      permissions: roles[user.role] ?? [],
      session_id: session.id,
    };
    return;
  }

  const apiKey = await apiKeyRepository.findActiveByHash(hashSecret(token));
  if (apiKey && (!apiKey.expires_at || new Date(apiKey.expires_at).getTime() > Date.now())) {
    req.user = {
      // Keys get their own principal; they must never borrow a human user's identity.
      id: `apikey:${apiKey.id}`,
      email: "api-key@finops.local",
      organization_id: apiKey.organization_id,
      role: "developer",
      permissions: (apiKey.scopes ?? []).filter((scope) => scope !== "*"),
      api_key_id: apiKey.id,
    };
    // Throttled so a busy integration does not turn every request into a write.
    if (!apiKey.last_used_at || Date.now() - new Date(apiKey.last_used_at).getTime() > API_KEY_TOUCH_INTERVAL_MS) {
      await apiKeyRepository.update({ id: apiKey.id, organization_id: apiKey.organization_id }, (k) => { k.last_used_at = new Date().toISOString(); });
    }
  }
}

export async function createAppServer() {
  await initDb(); // fails fast if the configured database is unreachable or unmigrated
  const server = createServer(async (req, res) => {
    req.requestId = randomUUID();
    req.correlationId = req.headers["x-correlation-id"] ?? req.requestId;
    try {
      req.body = await readJson(req);
      await authenticate(req);
      await route(req, res);
    } catch (error) {
      handleError(req, res, error);
    }
  });
  server.on("close", () => {
    closeDb().catch((error) => console.error("Error closing database:", describeDbError(error)));
  });
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let server;
  try {
    server = await createAppServer();
  } catch (error) {
    console.error(`Startup failed (${config.database.backend} backend): ${describeDbError(error)}`);
    process.exit(1);
  }
  server.listen(config.port, () => {
    console.log(`FinOps AI Copilot API listening on http://localhost:${config.port}/api/v1 (data backend: ${config.database.backend})`);
  });
  // Graceful shutdown: stop accepting connections, let in-flight requests finish, close the pool.
  const shutdown = (signal) => {
    console.log(`${signal} received, shutting down.`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

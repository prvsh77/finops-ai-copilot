import { createHash, randomUUID } from "node:crypto";
import { db } from "./db/index.mjs";
import { op } from "./db/query.mjs";
import { ApiError, validationError } from "./errors.mjs";

const TTL_MS = 24 * 60 * 60 * 1000;
const TABLE = "idempotency_keys";

function replay(existing, requestHash) {
  if (existing.request_hash !== requestHash) {
    throw new ApiError(409, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used with a different request body.");
  }
  if (existing.state !== "completed") {
    throw new ApiError(409, "IDEMPOTENCY_IN_PROGRESS", "A request with this Idempotency-Key is still being processed.");
  }
  return { status: existing.response_status, data: existing.response_data };
}

/**
 * Runs `handler` at most once per (organization, scope, Idempotency-Key).
 * `handler` must resolve to { status, data }. The key reservation, the handler's writes and the
 * stored response commit in ONE transaction: if anything fails, nothing is kept and the client
 * may retry. A concurrent duplicate blocks on the unique index (PostgreSQL) or the write queue
 * (JSON store) and then replays the committed response. Without the header the handler just runs.
 */
export async function withIdempotency(req, scope, handler) {
  const key = req.headers["idempotency-key"];
  if (key === undefined) return handler();
  if (typeof key !== "string" || !key.trim() || key.length > 255) {
    throw validationError([{ field: "Idempotency-Key", code: "INVALID", message: "Idempotency-Key must be 1-255 characters." }]);
  }

  const organizationId = req.user.organization_id;
  const requestHash = createHash("sha256").update(JSON.stringify(req.body ?? {})).digest("hex");
  const where = { organization_id: organizationId, scope, key };

  await db().purge(TABLE, { organization_id: organizationId, created_at: op.lt(new Date(Date.now() - TTL_MS).toISOString()) });

  try {
    return await db().transaction(async () => {
      const existing = await db().find(TABLE, where);
      if (existing) return replay(existing, requestHash);

      const reservation = await db().insert(TABLE, {
        id: `idem_${randomUUID()}`,
        ...where,
        request_hash: requestHash,
        state: "in_progress",
        response_status: null,
        response_data: null,
        created_at: new Date().toISOString(),
      });
      const result = await handler();
      await db().update(TABLE, { id: reservation.id, organization_id: organizationId }, (r) => {
        r.state = "completed";
        r.response_status = result.status;
        r.response_data = structuredClone(result.data);
      });
      return result;
    });
  } catch (error) {
    // Lost the race on the unique (organization_id, scope, key) index: the winner has committed.
    if (error?.code === "23505") {
      const existing = await db().find(TABLE, where);
      if (existing) return replay(existing, requestHash);
    }
    throw error;
  }
}

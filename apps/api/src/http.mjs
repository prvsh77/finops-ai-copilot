import { randomUUID } from "node:crypto";
import { ApiError } from "./errors.mjs";
import { config } from "./config.mjs";
import { describeDbError } from "./db/pg-backend.mjs";

/** CORS headers for every response, including streamed and file responses that bypass sendJson. */
export function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": config.corsOrigin,
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Idempotency-Key, X-Correlation-Id, X-Organization-Id",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Expose-Headers": "X-Request-Id, X-Correlation-Id, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Content-Disposition",
    Vary: "Origin",
  };
}

export function sendJson(res, status, payload, headers = {}) {
  const body = status === 204 ? "" : JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...corsHeaders(),
    ...headers,
  });
  res.end(body);
}

export function ok(req, res, data, status = 200, meta = {}) {
  sendJson(res, status, {
    data,
    meta: {
      request_id: req.requestId,
      timestamp: new Date().toISOString(),
      version: "1.0",
      ...meta,
    },
  });
}

export function noContent(res) {
  sendJson(res, 204, null);
}

// PostgreSQL error classes that are the client's fault or a transient outage, mapped without
// leaking SQL, table or constraint details to the response.
function fromDatabaseError(error) {
  switch (error?.code) {
    case "23505": return new ApiError(409, "RESOURCE_CONFLICT", "A resource with these unique values already exists.");
    case "23503": return new ApiError(400, "INVALID_REFERENCE", "A referenced resource does not exist in this organization.");
    case "23514":
    case "22P02":
    case "22001":
    case "22003": return new ApiError(400, "VALIDATION_ERROR", "The request contains a value that is not allowed.");
    case "57014": return new ApiError(503, "DATABASE_TIMEOUT", "The request took too long. Please retry.");
    case "ECONNREFUSED":
    case "ETIMEDOUT":
    case "57P01":
    case "57P03":
    case "08006":
    case "08001": return new ApiError(503, "DATABASE_UNAVAILABLE", "The database is temporarily unavailable. Please retry.");
    default:
      if (/timeout exceeded when trying to connect|Connection terminated/i.test(String(error?.message))) {
        return new ApiError(503, "DATABASE_UNAVAILABLE", "The database is temporarily unavailable. Please retry.");
      }
      return null;
  }
}

export function handleError(req, res, error) {
  const err = error instanceof ApiError ? error : fromDatabaseError(error) ?? new ApiError(500, "INTERNAL_ERROR", "An unexpected error occurred.");
  if (!(error instanceof ApiError)) {
    // Database errors are logged redacted (no connection strings or row values); code bugs keep their stack.
    const detail = err.code === "INTERNAL_ERROR" && !error?.severity ? error?.stack ?? String(error) : describeDbError(error);
    console.error("API Error:", req.requestId, err.code, detail);
  } else if (err.status >= 500) {
    console.error("API Error:", req.requestId, err.code, err.message);
  }
  if (res.headersSent) {
    res.end();
    return;
  }
  sendJson(res, err.status, {
    error: {
      code: err.code,
      message: err.message,
      details: err.details ?? [],
      request_id: req.requestId ?? randomUUID(),
      documentation_url: `https://docs.finopsaicopilot.com/api/errors#${err.code}`,
    },
  }, req.closeConnection ? { Connection: "close" } : {});
}

export const MAX_BODY_BYTES = 1024 * 1024;

export async function readJson(req) {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > MAX_BODY_BYTES) throw payloadTooLarge(req);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw payloadTooLarge(req);
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError(400, "INVALID_JSON", "Request body is not valid JSON.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiError(400, "INVALID_JSON", "Request body must be a JSON object.");
  }
  return parsed;
}

function payloadTooLarge(req) {
  req.closeConnection = true;
  return new ApiError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${MAX_BODY_BYTES} bytes.`);
}

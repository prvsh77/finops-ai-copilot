import { ApiError } from "./errors.mjs";

// Fixed-window counters keyed by caller-supplied key. Expired windows are swept
// periodically so the map only holds keys that are active right now.
const windows = new Map();
let nextSweepAt = 0;

function sweep(now) {
  for (const [key, entry] of windows) {
    if (entry.resetAt <= now) windows.delete(key);
  }
}

export function rateLimit(req, key, limit, windowMs) {
  const now = Date.now();
  if (now >= nextSweepAt) {
    sweep(now);
    nextSweepAt = now + Math.min(windowMs, 60_000);
  }
  let entry = windows.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + windowMs };
    windows.set(key, entry);
  }
  entry.count += 1;
  req.rateLimit = {
    limit,
    remaining: Math.max(0, limit - entry.count),
    reset: Math.ceil(entry.resetAt / 1000),
  };
  if (entry.count > limit) throw new ApiError(429, "RATE_LIMIT_EXCEEDED", "Rate limit exceeded. Please wait before making additional requests.");
}

export function rateLimitBucketCount() {
  return windows.size;
}

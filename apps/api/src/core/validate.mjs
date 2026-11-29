import { validationError } from "../errors.mjs";

/**
 * Identifier fields from request bodies must be non-empty strings. JSON allows objects and arrays
 * there, and those must never reach the data layer (where an object could be mistaken for a filter).
 */
export function assertIdStrings(body, fields, { optional = false } = {}) {
  const details = [];
  for (const field of fields) {
    const value = body?.[field];
    if (value === undefined || value === null || value === "") {
      if (!optional) details.push({ field, code: "REQUIRED", message: `${field} is required` });
      continue;
    }
    if (typeof value !== "string" || value.length > 128) {
      details.push({ field, code: "INVALID", message: `${field} must be a string id` });
    }
  }
  if (details.length) throw validationError(details);
}

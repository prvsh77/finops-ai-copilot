// Upper bound keeps amounts well inside the range where `amount * 100` is an exact integer.
export const MAX_AMOUNT = 1_000_000_000_000;

/** Returns an error message for an invalid monetary amount, or null if valid. */
export function validateAmount(amount) {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return "Amount must be a number.";
  if (amount <= 0) return "Amount must be greater than zero.";
  if (amount > MAX_AMOUNT) return `Amount must not exceed ${MAX_AMOUNT}.`;
  if (Math.abs(Math.round(amount * 100) - amount * 100) > 1e-6) return "Amount may have at most 2 decimal places.";
  return null;
}

export function isCurrencyCode(value) {
  return typeof value === "string" && /^[A-Z]{3}$/.test(value);
}

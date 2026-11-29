/** Copies only the allowed keys that are present in `source` (guards against mass assignment). */
export function pick(source, allowed) {
  const out = {};
  for (const key of allowed) {
    if (source && Object.hasOwn(source, key) && source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

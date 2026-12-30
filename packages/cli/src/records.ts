/** Changes every value, and keeps the keys. */
export function mapValues<T, U>(
  values: Record<string, T>,
  change: (value: T) => U,
): Record<string, U> {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, change(value)]));
}

/** Leaves out the keys that `others` has. */
export function without<T>(
  values: Record<string, T>,
  others: Record<string, unknown>,
): Record<string, T> {
  return Object.fromEntries(Object.entries(values).filter(([key]) => !Object.hasOwn(others, key)));
}

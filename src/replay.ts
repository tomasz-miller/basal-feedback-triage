/** Milliseconds between two sends for a rate given in tickets per second. */
export function pace(rate: number): number {
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new RangeError(`rate must be a positive number of tickets per second, got ${String(rate)}`)
  }
  return 1000 / rate
}

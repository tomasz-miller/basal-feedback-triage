// copied from basal-demo@b3c7a26 src/basal/calibration.ts
// Calibration file 2 (FORMAT2.md section 7): temperatures per question type and option-count bucket, and confidence
// thresholds certified per type. Lookups ported from rkinas/basal@v2.0.0 basal/server.py (temperature, certified).

export type Prim = 'choice' | 'noul' | 'score'

export interface Calibration {
  prompt?: number
  /** Option orders the file was fitted with (FORMAT2.md 7.7). */
  orders?: 1 | 2 | 'auto'
  fitted_on?: { orders?: 1 | 2 | 'auto' }
  temperature_per_prim?: Partial<Record<Prim, number>>
  temperature_per_bucket?: Partial<Record<Prim, Record<string, number>>>
  thresholds?: Record<
    string,
    { confidence?: number | null; per_type?: Partial<Record<Prim, { confidence: number | null; heldout_coverage?: number; heldout_error?: number | null }>> }
  >
  [key: string]: unknown
}

/** Bucket keys must be "lo-hi" with lo <= hi; a file for another prompt format is refused (FORMAT2.md 7.2). */
export function checkCalibration(cal: Calibration, format: number, name: string) {
  for (const [t, buckets] of Object.entries(cal.temperature_per_bucket ?? {}))
    for (const b of Object.keys(buckets ?? {})) {
      const m = /^(\d+)-(\d+)$/.exec(b)
      if (!m || Number(m[1]) > Number(m[2])) throw new Error(`${name}: temperature_per_bucket["${t}"] has a bad bucket "${b}"`)
    }
  if (cal.prompt != null && cal.prompt !== format)
    throw new Error(`${name} was fitted for prompt format ${cal.prompt}, the model uses format ${format}`)
}

/** T of a question type with k options: its bucket, else its per-type temperature, else 1 (FORMAT2.md 7.1). */
export function temperatureOf(cal: Calibration, prim: Prim, k: number): number {
  for (const [b, T] of Object.entries(cal.temperature_per_bucket?.[prim] ?? {})) {
    const [lo, hi] = b.split('-').map(Number)
    if (lo! <= k && k <= hi!) return T
  }
  return cal.temperature_per_prim?.[prim] ?? 1
}

/** Option orders the file's temperatures and thresholds hold for; undefined when the file does not say. */
export function fittedOrders(cal: Calibration) {
  return cal.fitted_on?.orders ?? cal.orders
}

/**
 * The confidence threshold certified for `maxError` and a question type, or null (that type's decisions with this
 * max_error are deferred). The pooled threshold is informational and never applied (FORMAT2.md 7.3). A request served
 * with other option orders than the file was fitted for has no certificate (7.7).
 */
export function certifiedThreshold(cal: Calibration, prim: Prim, maxError: number, orders: 1 | 2): number | null {
  const fitted = fittedOrders(cal)
  if (fitted != null && fitted !== orders) return null
  const entry = cal.thresholds?.[pyFloatKey(maxError)]
  return entry?.per_type?.[prim]?.confidence ?? null
}

/** Python's str(float(x)): 0.05 -> "0.05", 1 -> "1.0" — the key format of `thresholds`. */
function pyFloatKey(x: number) {
  return Number.isInteger(x) ? x.toFixed(1) : String(x)
}

/** max_error targets the file has an entry for, e.g. [0.01, 0.05]. */
export function maxErrorTargets(cal: Calibration): number[] {
  return Object.keys(cal.thresholds ?? {})
    .map(Number)
    .sort((a, b) => a - b)
}

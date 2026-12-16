// copied from basal-demo@b3c7a26 src/basal/stats.ts
// Statistics over decisions with known answers: how far a measured error rate can be trusted, how well calibrated the
// confidences are, and what share of decisions a confidence threshold automates.

/** P(X <= x) for X ~ Binomial(n, p). */
function binomCdf(x: number, n: number, p: number): number {
  if (p <= 0) return 1
  if (p >= 1) return x >= n ? 1 : 0
  let term = Math.pow(1 - p, n) // P(X = 0)
  let sum = term
  for (let i = 1; i <= x; i++) {
    term *= ((n - i + 1) / i) * (p / (1 - p))
    sum += term
  }
  return Math.min(sum, 1)
}

/**
 * One-sided Clopper-Pearson upper bound on an error rate: the largest p with P(X <= errors | n, p) >= alpha.
 * With 0 errors this is 1 - alpha^(1/n): 0/59 -> 0.0495, 0/40 -> 0.0722 at alpha 0.05. basal certifies thresholds
 * with this bound at 95% (CALIBRATION.json "method").
 */
export function clopperPearsonUpper(errors: number, n: number, alpha = 0.05): number {
  if (n <= 0) return 1
  if (errors >= n) return 1
  if (errors === 0) return 1 - Math.pow(alpha, 1 / n)
  let lo = errors / n
  let hi = 1
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2
    if (binomCdf(errors, n, mid) > alpha) lo = mid
    else hi = mid
  }
  return hi
}

/** Fewest error-free decisions whose one-sided upper bound is at most `target` (0.05 -> 59). */
export function samplesForZeroErrors(target: number, alpha = 0.05): number {
  return Math.ceil(Math.log(alpha) / Math.log(1 - target))
}

export interface Scored {
  /** Probability the model gave the answer it chose. */
  confidence: number
  correct: boolean
}

export interface Bin {
  lo: number
  hi: number
  n: number
  /** Mean confidence in the bin. */
  confidence: number
  /** Share correct in the bin (NaN when empty). */
  accuracy: number
}

/** Equal-width reliability bins over [lo, 1]; empty bins are kept with n = 0. */
export function reliabilityBins(items: Scored[], bins = 10, lo = 0): Bin[] {
  const w = (1 - lo) / bins
  const out: Bin[] = Array.from({ length: bins }, (_, i) => ({ lo: lo + i * w, hi: lo + (i + 1) * w, n: 0, confidence: 0, accuracy: 0 }))
  for (const it of items) {
    const i = Math.min(bins - 1, Math.max(0, Math.floor((it.confidence - lo) / w)))
    const b = out[i]!
    b.n++
    b.confidence += it.confidence
    b.accuracy += it.correct ? 1 : 0
  }
  for (const b of out) {
    b.confidence = b.n ? b.confidence / b.n : (b.lo + b.hi) / 2
    b.accuracy = b.n ? b.accuracy / b.n : NaN
  }
  return out
}

/** Expected calibration error: bin-weighted |accuracy - confidence|. */
export function ece(items: Scored[], bins = 10): number {
  const n = items.length
  if (!n) return 0
  return reliabilityBins(items, bins).reduce((s, b) => (b.n ? s + (b.n / n) * Math.abs(b.accuracy - b.confidence) : s), 0)
}

/** Mean squared error of the probability the model gave each option, against one-hot truth. */
export function brier(probs: number[][], truth: number[]): number {
  if (!probs.length) return 0
  const s = probs.reduce((acc, p, i) => acc + p.reduce((a, v, j) => a + (v - (j === truth[i] ? 1 : 0)) ** 2, 0), 0)
  return s / probs.length
}

/** Mean negative log probability of the true option (natural log, clipped at 1e-12). */
export function logLoss(probs: number[][], truth: number[]): number {
  if (!probs.length) return 0
  return -probs.reduce((acc, p, i) => acc + Math.log(Math.max(p[truth[i]!] ?? 0, 1e-12)), 0) / probs.length
}

export interface CoveragePoint {
  threshold: number
  /** Share of decisions with confidence >= threshold (automated). */
  coverage: number
  automated: number
  errors: number
  /** Error rate among automated decisions (0 when none is automated). */
  error: number
  /** One-sided 95% Clopper-Pearson upper bound on that error rate. */
  errorUpper: number
}

/** Coverage and error among automated decisions at every distinct confidence: a step function, not smoothed. */
export function coverageCurve(items: Scored[], alpha = 0.05): CoveragePoint[] {
  const n = items.length
  const thresholds = [...new Set(items.map((i) => i.confidence))].sort((a, b) => a - b)
  return thresholds.map((t) => {
    const acc = items.filter((i) => i.confidence >= t)
    const errors = acc.filter((i) => !i.correct).length
    return {
      threshold: t,
      coverage: n ? acc.length / n : 0,
      automated: acc.length,
      errors,
      error: acc.length ? errors / acc.length : 0,
      errorUpper: clopperPearsonUpper(errors, acc.length, alpha),
    }
  })
}

/** Point of the curve at a given threshold (decisions with confidence >= t). */
export function atThreshold(items: Scored[], t: number, alpha = 0.05): CoveragePoint {
  const acc = items.filter((i) => i.confidence >= t)
  const errors = acc.filter((i) => !i.correct).length
  return {
    threshold: t,
    coverage: items.length ? acc.length / items.length : 0,
    automated: acc.length,
    errors,
    error: acc.length ? errors / acc.length : 0,
    errorUpper: clopperPearsonUpper(errors, acc.length, alpha),
  }
}

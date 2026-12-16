// copied from basal-demo@b3c7a26 src/basal/readout.ts
// Code readout: next-token logprobs of the option codes -> calibrated probabilities (FORMAT2.md 3.7, 5.1, 5.2).
import { CODES } from './prompt.js'
import type { TopLogprob } from './types.js'

export function softmax(xs: number[]): number[] {
  const m = Math.max(...xs)
  const e = xs.map((x) => Math.exp(x - m))
  const s = e.reduce((a, b) => a + b, 0)
  return e.map((x) => x / s)
}

export interface CodeReadout {
  logprobs: number[]
  /** Positions whose code was not among the returned top logprobs. */
  missing: number[]
  /** Smallest returned logprob, given to the missing codes; null when none is missing. */
  floor: number | null
}

/**
 * Logprob of each of the first k codes among the top tokens (exact token text match). The runtime returns only the
 * top few tokens (10 on LM Studio MLX), so a code can be missing. Its true logprob is at most the smallest returned
 * one, so it gets that value: the winner's probability is then a lower bound of the full readout's, never inflated
 * (basal's HTTP backends use -1e9 instead, which overstates the winner).
 */
export function codeLogprobs(top: TopLogprob[], k: number): CodeReadout {
  if (!top.length) throw new Error('The runtime returned no top logprobs')
  const byToken = new Map<string, number>()
  for (const t of top) if (!byToken.has(t.token)) byToken.set(t.token, t.logprob)
  const floor = Math.min(...top.map((t) => t.logprob))
  const missing: number[] = []
  const logprobs = Array.from({ length: k }, (_, i) => {
    const lp = byToken.get(CODES[i]!)
    if (lp === undefined) missing.push(i)
    return lp ?? floor
  })
  if (missing.length === k) throw new Error('None of the option codes is among the returned top logprobs')
  return { logprobs, missing, floor: missing.length ? floor : null }
}

/** Position probabilities of every option order -> mean in the canonical order. */
export function averageOrders(perms: number[][], positionProbs: number[][]): number[] {
  const k = perms[0]!.length
  const sum = new Array<number>(k).fill(0)
  perms.forEach((perm, o) => {
    perm.forEach((j, pos) => {
      sum[j]! += positionProbs[o]![pos]!
    })
  })
  return sum.map((v) => v / perms.length)
}

/** softmax(log(max(p, 1e-12)) / T): the calibrated temperature, applied to the averaged distribution. */
export function applyTemperature(p: number[], T: number): number[] {
  if (T === 1) return p
  return softmax(p.map((v) => Math.log(Math.max(v, 1e-12)) / T))
}

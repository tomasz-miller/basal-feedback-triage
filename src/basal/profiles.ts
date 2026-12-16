// copied from basal-demo@b3c7a26 src/basal/profiles.ts
// What the demo needs to know about a served model: prompt format, option orders, calibration file and the limits of
// the runtime that serves it. Measured on LM Studio (MLX engine), see docs/m0-measurements.md.
import mlxCalibration from './calibration/basal-2.0-mlx.json' with { type: 'json' }
import { certifiedThreshold, checkCalibration, type Calibration } from './calibration.js'

export interface ModelProfile {
  id: string
  label: string
  /** Matches the model id LM Studio (or a recording) reports. */
  match: RegExp
  format: 2
  /** Option orders per question; the calibration file holds for this many. */
  orders: 1 | 2
  calibration: Calibration
  /** Which calibration file, for display. */
  calibrationName: string
  /** Largest top_logprobs the runtime returns: questions with more options can't be read. */
  topLogprobs: number
  /** LM Studio's MLX engine returns no logprobs with max_tokens 1 after an assistant prefill. */
  maxTokens: number
  /** Granularity of the logprobs the runtime returns (bf16 logits), 0 when exact. */
  logprobStep: number
}

const cal = mlxCalibration as unknown as Calibration
checkCalibration(cal, 2, 'CALIBRATION.mlx.json')

export const PROFILES: ModelProfile[] = [
  {
    id: 'basal-2.0-4.5b-mlx',
    label: 'basal-2.0-4.5B MLX 8-bit (LM Studio)',
    match: /basal-2\.0/i,
    format: 2,
    orders: 1,
    calibration: cal,
    calibrationName: 'CALIBRATION.mlx.json',
    topLogprobs: 10,
    maxTokens: 2,
    logprobStep: 0.125,
  },
]

export class UnsupportedModelError extends Error {}

export function profileFor(modelId: string): ModelProfile {
  const p = PROFILES.find((x) => x.match.test(modelId))
  if (p) return p
  if (/basal-1/i.test(modelId))
    throw new UnsupportedModelError(`${modelId} uses prompt format 1; this demo serves basal-2.0 — load basal-2.0-4.5B-MLX-8bit`)
  throw new UnsupportedModelError(`No profile for model "${modelId}" — load basal-2.0-4.5B-MLX-8bit in LM Studio`)
}

export const DEFAULT_PROFILE = PROFILES[0]!

/** Confidence threshold certified for choice questions at 5% error on the default profile (0.9767 on MLX). */
export const CHOICE_5 = certifiedThreshold(DEFAULT_PROFILE.calibration, 'choice', 0.05, DEFAULT_PROFILE.orders)

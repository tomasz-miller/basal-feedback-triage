import { decide } from '../basal/engine.js'
import type { Transport } from '../basal/types.js'
import { CATEGORIES, FRUSTRATIONS, QUESTIONS, type Category, type Frustration } from './questions.js'

export interface Classification {
  category: Category
  categoryConfidence: number
  /** Every category option code was among the returned top logprobs, so the probabilities are exact. */
  complete: boolean
  categoryProbs: Record<Category, number>
  /** P(urgent = true). */
  urgentProb: number
  frustrationProbs: Record<Frustration, number>
  /** Expected frustration level, 0 (calm) .. 3 (angry). */
  frustrationScore: number
  model: string
  latencyMs: number
}

function pick<K extends string>(keys: readonly K[], probs: Record<string, number>): Record<K, number> {
  return Object.fromEntries(keys.map((k) => [k, probs[k] ?? 0])) as Record<K, number>
}

export async function classify(text: string, transport: Transport, signal?: AbortSignal): Promise<Classification> {
  const res = await decide({ state: text, questions: QUESTIONS }, transport, { signal })
  const { category, urgent, frustration } = res.response.answers
  if (category?.type !== 'choice' || urgent?.type !== 'noul' || frustration?.type !== 'score') {
    throw new Error('Basal returned an unexpected answer shape')
  }
  return {
    category: category.choice as Category,
    categoryConfidence: category.confidence,
    complete: res.traces.category!.branches.every((b) => b.complete),
    categoryProbs: pick(CATEGORIES, category.probabilities),
    urgentProb: urgent.noul,
    frustrationProbs: pick(FRUSTRATIONS, frustration.probabilities),
    frustrationScore: frustration.score,
    model: res.response.model,
    latencyMs: res.response.usage.latency_ms,
  }
}

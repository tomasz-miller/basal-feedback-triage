import { FRUSTRATIONS, type Category, type Frustration } from './decision/questions.js'

/**
 * One row of the ticket view. route and priority are null until the router has handled the ticket; category,
 * categoryConfidence and frustration are null while there is no classification, and then reason says why.
 */
export interface TicketRow {
  id: string
  text: string
  /** ISO 8601. */
  receivedAt: string
  category: Category | null
  categoryConfidence: number | null
  route: string | null
  priority: 'high' | 'normal' | null
  frustration: Frustration | null
  reason: string | null
}

/**
 * The most probable frustration level; on a tie the calmer one. null when there is no classification or its stored
 * frustrationProbs are unusable: the row comes from jsonb, and one bad row must not fail the whole list.
 */
export function frustrationOf(classification: { frustrationProbs?: Partial<Record<Frustration, unknown>> | null } | null): Frustration | null {
  const probs = classification?.frustrationProbs
  if (typeof probs !== 'object' || probs === null) return null
  let best: Frustration | null = null
  let bestProb = -Infinity
  for (const level of FRUSTRATIONS) {
    const prob = probs[level]
    if (typeof prob !== 'number' || !Number.isFinite(prob)) return null
    if (prob > bestProb) {
      best = level
      bestProb = prob
    }
  }
  return best
}

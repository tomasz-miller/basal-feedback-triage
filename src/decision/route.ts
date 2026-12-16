import type { Classification } from './classify.js'
import type { Category } from './questions.js'

export interface Routing {
  route: `orders.${Exclude<Category, 'other'>}` | 'human-review'
  priority: 'high' | 'normal'
}

/** Priority is high when P(frustrated)+P(angry) or P(urgent) reaches this. Exported so the report can measure the same rule. */
export const HIGH_PRIORITY_PROB = 0.5

/** null means Basal was unavailable: the feedback goes to a person without a classification. */
export function route(c: Classification | null, threshold: number): Routing {
  if (c === null) return { route: 'human-review', priority: 'normal' }
  const priority =
    c.frustrationProbs.frustrated + c.frustrationProbs.angry >= HIGH_PRIORITY_PROB || c.urgentProb >= HIGH_PRIORITY_PROB
      ? 'high'
      : 'normal'
  // Written as a positive test so that a NaN confidence or threshold fails closed to human review.
  const confident = c.categoryConfidence >= threshold
  if (c.category === 'other' || !confident) return { route: 'human-review', priority }
  return { route: `orders.${c.category}`, priority }
}

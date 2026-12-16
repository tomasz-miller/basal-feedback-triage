import { describe, expect, it } from 'vitest'
import type { Classification } from '../../src/decision/classify.js'
import { CATEGORIES, type Category, type Frustration } from '../../src/decision/questions.js'
import { route } from '../../src/decision/route.js'

const THRESHOLD = 0.9767

function classification(over: {
  category?: Category
  confidence?: number
  urgentProb?: number
  annoyed?: number
  frustrated?: number
  angry?: number
} = {}): Classification {
  const category = over.category ?? 'wrong_item'
  const annoyed = over.annoyed ?? 0
  const frustrated = over.frustrated ?? 0
  const angry = over.angry ?? 0
  const rest = 1 - annoyed - frustrated - angry
  if (rest < 0) throw new Error('fixture: frustration probabilities exceed 1')
  const frustrationProbs: Record<Frustration, number> = { calm: rest, annoyed, frustrated, angry }
  const categoryConfidence = over.confidence ?? 0.98
  // Valid distribution: the remaining mass is spread evenly over the other categories.
  const others = CATEGORIES.filter((k) => k !== category)
  const categoryProbs = Object.fromEntries([
    ...others.map((k) => [k, (1 - categoryConfidence) / others.length]),
    [category, categoryConfidence],
  ]) as Record<Category, number>
  return {
    category,
    categoryConfidence,
    complete: true,
    categoryProbs,
    urgentProb: over.urgentProb ?? 0,
    frustrationProbs,
    frustrationScore: annoyed + frustrated * 2 + angry * 3,
    model: 'basal-2.0-4.5b-mlx',
    latencyMs: 10,
  }
}

describe('route: topic', () => {
  it('sends a confident category to its team topic', () => {
    expect(route(classification({ category: 'wrong_item', confidence: 0.98 }), THRESHOLD).route).toBe('orders.wrong_item')
  })

  it('treats confidence exactly at the threshold as confident (>=)', () => {
    expect(route(classification({ confidence: THRESHOLD }), THRESHOLD).route).toBe('orders.wrong_item')
  })

  it('sends confidence just below the threshold to human review', () => {
    expect(route(classification({ confidence: 0.97 }), THRESHOLD).route).toBe('human-review')
  })

  it('sends "other" to human review even when confident', () => {
    expect(route(classification({ category: 'other', confidence: 0.99 }), THRESHOLD).route).toBe('human-review')
  })

  it.each([
    'where_is_my_order', 'not_delivered', 'incomplete', 'wrong_item', 'damaged', 'return',
  ] as const)('maps %s to orders.%s', (category) => {
    expect(route(classification({ category, confidence: 0.99 }), THRESHOLD).route).toBe(`orders.${category}`)
  })

  it('sends a NaN confidence or threshold to human review (fails closed)', () => {
    expect(route(classification({ confidence: Number.NaN }), THRESHOLD).route).toBe('human-review')
    expect(route(classification({ confidence: 0.99 }), Number.NaN).route).toBe('human-review')
  })

  it('sends a missing classification (Basal unavailable) to human review with normal priority', () => {
    expect(route(null, THRESHOLD)).toEqual({ route: 'human-review', priority: 'normal' })
  })
})

describe('route: priority', () => {
  it('is high when P(frustrated)+P(angry) reaches 0.5', () => {
    expect(route(classification({ frustrated: 0.25, angry: 0.25 }), THRESHOLD).priority).toBe('high')
  })

  it('is normal below 0.5 on both frustration and urgency', () => {
    expect(route(classification({ frustrated: 0.29, angry: 0.2, urgentProb: 0.49 }), THRESHOLD).priority).toBe('normal')
  })

  it('is not raised by annoyed mass alone', () => {
    expect(route(classification({ annoyed: 0.9 }), THRESHOLD).priority).toBe('normal')
  })

  it('is high when P(urgent) is 0.5', () => {
    expect(route(classification({ urgentProb: 0.5 }), THRESHOLD).priority).toBe('high')
  })

  it('does not change the topic', () => {
    const calm = route(classification({ category: 'damaged', confidence: 0.99 }), THRESHOLD)
    const urgent = route(classification({ category: 'damaged', confidence: 0.99, urgentProb: 0.9, angry: 0.9 }), THRESHOLD)
    expect(urgent.priority).toBe('high')
    expect(urgent.route).toBe(calm.route)
  })

  it('applies to human-review routes too', () => {
    expect(route(classification({ category: 'other', angry: 0.8 }), THRESHOLD)).toEqual({
      route: 'human-review',
      priority: 'high',
    })
  })
})

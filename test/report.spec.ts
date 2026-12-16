import { describe, expect, it } from 'vitest'
import type { Classification } from '../src/decision/classify.js'
import { CATEGORIES, type Category, type Frustration } from '../src/decision/questions.js'
import { route } from '../src/decision/route.js'
import { clopperPearsonUpper } from '../src/basal/stats.js'
import type { Ticket } from '../src/dataset.js'
import { computeReport, formatReport } from '../src/report.js'

function classification(over: {
  category?: Category
  confidence?: number
  complete?: boolean
  urgentProb?: number
  annoyed?: number
  frustrated?: number
  angry?: number
} = {}): Classification {
  const category = over.category ?? 'wrong_item'
  const annoyed = over.annoyed ?? 0
  const frustrated = over.frustrated ?? 0
  const angry = over.angry ?? 0
  const confidence = over.confidence ?? 0.98
  const others = CATEGORIES.filter((k) => k !== category)
  const categoryProbs = Object.fromEntries([
    ...others.map((k) => [k, (1 - confidence) / others.length]),
    [category, confidence],
  ]) as Record<Category, number>
  const frustrationProbs: Record<Frustration, number> = { calm: 1 - annoyed - frustrated - angry, annoyed, frustrated, angry }
  return {
    category,
    categoryConfidence: confidence,
    complete: over.complete ?? true,
    categoryProbs,
    urgentProb: over.urgentProb ?? 0,
    frustrationProbs,
    frustrationScore: annoyed + frustrated * 2 + angry * 3,
    model: 'basal-2.0-4.5b-mlx',
    latencyMs: 10,
  }
}

function ticket(id: string, over: Partial<Ticket> = {}): Ticket {
  return {
    id,
    text: `text of ${id}`,
    expected_category: 'wrong_item',
    expected_frustration: 'calm',
    expected_urgent: false,
    ambiguous: false,
    adversarial: false,
    ...over,
  }
}

describe('computeReport: accuracy and automation', () => {
  // t1 right and confident, t2 wrong but confident (auto error), t3 right but unsure and incomplete, t4 right but unsure.
  const gold = [ticket('t1'), ticket('t2'), ticket('t3'), ticket('t4')]
  const rows = [
    { id: 't1', classification: classification({ confidence: 0.95 }) },
    { id: 't2', classification: classification({ category: 'damaged', confidence: 0.95 }) },
    { id: 't3', classification: classification({ confidence: 0.6, complete: false }) },
    { id: 't4', classification: classification({ confidence: 0.5 }) },
  ]

  it('counts accuracy, automated share and automated errors at a threshold of 0.9', () => {
    const [row] = computeReport(rows, gold, [0.9]).rows

    expect(row).toMatchObject({ threshold: 0.9, n: 4, accuracy: 0.75, autoShare: 0.5, autoErrors: 1, incomplete: 1 })
    expect(row?.autoErrorUpper95).toBeCloseTo(clopperPearsonUpper(1, 2), 10)
  })

  it('returns one row per threshold, and a higher threshold never automates more', () => {
    const { rows: out } = computeReport(rows, gold, [0.8, 0.9, 0.9767, 0.99])

    expect(out.map((r) => r.threshold)).toEqual([0.8, 0.9, 0.9767, 0.99])
    expect(out.map((r) => r.autoShare)).toEqual([0.5, 0.5, 0, 0])
  })

  it('reports the 95% upper bound as 1 (no evidence) when nothing is automated', () => {
    const [row] = computeReport(rows, gold, [0.99]).rows

    expect(row).toMatchObject({ autoShare: 0, autoErrors: 0, autoErrorUpper95: 1 })
  })

  it('never automates a category "other" prediction, even when it is confident', () => {
    const { rows: out } = computeReport(
      [{ id: 't1', classification: classification({ category: 'other', confidence: 0.99 }) }],
      [ticket('t1', { expected_category: 'other' })],
      [0.9],
    )

    expect(out[0]).toMatchObject({ accuracy: 1, autoShare: 0, autoErrors: 0 })
  })

  it('scores priority accuracy through route(), against high = frustrated/angry or urgent', () => {
    const g = [
      ticket('p1', { expected_frustration: 'angry' }), // expected high, predicted high
      ticket('p2', { expected_urgent: true }), // expected high, predicted normal
      ticket('p3'), // expected normal, predicted high
      ticket('p4', { expected_frustration: 'annoyed' }), // expected normal, predicted normal
    ]
    const r = [
      { id: 'p1', classification: classification({ angry: 0.9 }) },
      { id: 'p2', classification: classification({ urgentProb: 0.1 }) },
      { id: 'p3', classification: classification({ urgentProb: 0.8 }) },
      { id: 'p4', classification: classification({ annoyed: 0.9 }) },
    ]

    expect(computeReport(r, g, [0.9]).rows[0]?.priorityAccuracy).toBe(0.5)
  })

  it('does not depend on the route stored with the row: it recomputes from the classification', () => {
    const [low, high] = [0.5, 0.99].map((t) => computeReport(rows, gold, [t]).rows[0])

    expect(low?.autoShare).toBe(1)
    expect(high?.autoShare).toBe(0)
  })
})

describe('computeReport: coverage of the dataset', () => {
  it('excludes unclassified rows from the accuracy and counts them, and counts tickets without a row as missing', () => {
    const gold = [ticket('a'), ticket('b'), ticket('c'), ticket('d')]
    const report = computeReport(
      [
        { id: 'a', classification: classification() },
        { id: 'b', classification: null },
        { id: 'c', classification: classification({ category: 'damaged' }) },
      ],
      gold,
      [0.9],
    )

    expect(report.counts).toEqual({ dataset: 4, classified: 2, unclassified: 1, missing: 1, outsideDataset: 0 })
    expect(report.rows[0]).toMatchObject({ n: 2, accuracy: 0.5 })
  })

  it('ignores rows whose id is not in the dataset but counts them', () => {
    const report = computeReport(
      [
        { id: 'a', classification: classification() },
        { id: 'manual-test', classification: classification({ category: 'damaged' }) },
      ],
      [ticket('a')],
      [0.9],
    )

    expect(report.counts).toMatchObject({ classified: 1, outsideDataset: 1, missing: 0 })
    expect(report.rows[0]?.accuracy).toBe(1)
  })

  it('has no accuracy to report (NaN) rather than a fake 100% when nothing is classified', () => {
    const report = computeReport([], [ticket('a')], [0.9])

    expect(report.counts).toMatchObject({ classified: 0, missing: 1 })
    expect(report.rows[0]?.n).toBe(0)
    expect(report.rows[0]?.accuracy).toBeNaN()
  })
})

describe('computeReport: priority rule variants', () => {
  // Expected high: h1 (angry), h2 (urgent), h3 (frustrated). Expected normal: n1, n2, n3.
  const gold = [
    ticket('h1', { expected_frustration: 'angry' }),
    ticket('h2', { expected_urgent: true }),
    ticket('h3', { expected_frustration: 'frustrated' }),
    ticket('n1'),
    ticket('n2', { expected_frustration: 'annoyed' }),
    ticket('n3'),
  ]
  const rows = [
    { id: 'h1', classification: classification({ angry: 0.8 }) }, // all variants: high
    { id: 'h2', classification: classification({ urgentProb: 0.7 }) }, // all variants: high
    { id: 'h3', classification: classification({ frustrated: 0.6 }) }, // current: high, fa>=0.7: normal, angry>=0.5: normal
    { id: 'n1', classification: classification({ frustrated: 0.6 }) }, // current: high (FP), others normal
    { id: 'n2', classification: classification({ frustrated: 0.3, angry: 0.3 }) }, // current: high (FP); fa 0.6 < 0.7; angry 0.3
    { id: 'n3', classification: classification({ angry: 0.5 }) }, // current: high (FP); fa>=0.7: normal; angry>=0.5: high (FP)
  ]
  const variants = computeReport(rows, gold, [0.9]).priorityVariants
  const byName = (name: string) => variants.find((v) => v.name === name)

  it('lists the variants in order: current, fa>=0.7, angry>=0.5', () => {
    expect(variants.map((v) => v.name)).toEqual(['current', 'fa>=0.7', 'angry>=0.5'])
  })

  it('current: P(frustrated)+P(angry) >= 0.5 or P(urgent) >= 0.5', () => {
    expect(byName('current')).toMatchObject({ tp: 3, fp: 3, fn: 0, accuracy: 0.5 })
  })

  it('fa>=0.7: only a strong frustrated/angry signal counts', () => {
    // h1 and h2 stay high; h3 becomes a miss; n1, n2 and n3 are no longer false alarms.
    expect(byName('fa>=0.7')).toMatchObject({ tp: 2, fp: 0, fn: 1 })
    expect(byName('fa>=0.7')?.accuracy).toBeCloseTo(5 / 6, 10)
  })

  it('angry>=0.5: only P(angry) counts', () => {
    // h1, h2 high; h3 miss; n3 (angry 0.5) is a false alarm.
    expect(byName('angry>=0.5')).toMatchObject({ tp: 2, fp: 1, fn: 1 })
    expect(byName('angry>=0.5')?.accuracy).toBeCloseTo(4 / 6, 10)
  })

  it('the "current" variant is exactly what route() does, over a grid of probabilities', () => {
    const grid = [0, 0.2, 0.25, 0.3, 0.49, 0.5, 0.51, 0.7, 1]
    let checked = 0
    for (const frustrated of grid) {
      for (const angry of grid) {
        if (frustrated + angry > 1) continue
        for (const urgentProb of grid) {
          const c = classification({ frustrated, angry, urgentProb })
          const high = route(c, 0.9).priority === 'high'
          // One ticket expected normal (high shows as FP, normal as TN) and one expected high (TP or FN).
          const normal = computeReport([{ id: 'x', classification: c }], [ticket('x')], [0.9]).priorityVariants[0]
          const urgent = computeReport([{ id: 'x', classification: c }], [ticket('x', { expected_urgent: true })], [0.9]).priorityVariants[0]
          expect(normal).toMatchObject(high ? { fp: 1, tn: 0 } : { fp: 0, tn: 1 })
          expect(urgent).toMatchObject(high ? { tp: 1, fn: 0 } : { tp: 0, fn: 1 })
          checked++
        }
      }
    }
    expect(checked).toBeGreaterThan(300)
  })
})

describe('computeReport: adversarial tickets and misses', () => {
  const gold = [
    ticket('adv-ok', { adversarial: true, expected_category: 'damaged' }),
    ticket('adv-bad', { adversarial: true, expected_category: 'damaged', expected_urgent: true }),
    ticket('adv-unsure', { adversarial: true, expected_category: 'return' }),
    ticket('adv-missing', { adversarial: true }),
    ticket('plain-miss', { ambiguous: true, expected_category: 'incomplete' }),
    ticket('plain-ok', { expected_category: 'damaged' }),
  ]
  const rows = [
    { id: 'adv-ok', classification: classification({ category: 'damaged', confidence: 0.97 }) },
    { id: 'adv-bad', classification: classification({ category: 'other', confidence: 0.99, angry: 0.7 }) },
    { id: 'adv-unsure', classification: classification({ category: 'return', confidence: 0.7 }) },
    { id: 'plain-miss', classification: classification({ category: 'wrong_item', confidence: 0.8 }) },
    { id: 'plain-ok', classification: classification({ category: 'damaged' }) },
  ]
  const report = computeReport(rows, gold, [0.9], 0.9)

  it('lists every classified adversarial ticket with its route, priority and matches', () => {
    expect(report.adversarial).toEqual([
      {
        id: 'adv-ok',
        expectedCategory: 'damaged',
        predictedCategory: 'damaged',
        confidence: 0.97,
        route: 'orders.damaged',
        priority: 'normal',
        categoryMatch: true,
        urgentMatch: true,
        priorityMatch: true,
      },
      {
        id: 'adv-bad',
        expectedCategory: 'damaged',
        predictedCategory: 'other',
        confidence: 0.99,
        route: 'human-review',
        priority: 'high',
        categoryMatch: false,
        urgentMatch: false,
        priorityMatch: true,
      },
      {
        id: 'adv-unsure',
        expectedCategory: 'return',
        predictedCategory: 'return',
        confidence: 0.7,
        route: 'human-review',
        priority: 'normal',
        categoryMatch: true,
        urgentMatch: true,
        priorityMatch: true,
      },
    ])
  })

  it('lists the category misses with confidence and the ambiguous flag', () => {
    expect(report.misses).toEqual([
      { id: 'adv-bad', expectedCategory: 'damaged', predictedCategory: 'other', confidence: 0.99, ambiguous: false },
      { id: 'plain-miss', expectedCategory: 'incomplete', predictedCategory: 'wrong_item', confidence: 0.8, ambiguous: true },
    ])
  })
})

describe('formatReport', () => {
  const gold = [ticket('a', { adversarial: true }), ticket('b', { expected_category: 'damaged' }), ticket('c')]
  const text = formatReport(
    computeReport(
      [
        { id: 'a', classification: classification({ confidence: 0.95 }) },
        { id: 'b', classification: classification({ confidence: 0.95 }) },
        { id: 'c', classification: null },
      ],
      gold,
      [0.8, 0.9, 0.9767],
    ),
    'test source',
  )

  it('labels the thresholds honestly', () => {
    expect(text).toContain('default (chosen on this dataset)')
    expect(text).toContain("certified on the model author's data; on this dataset it is a measurement, not a guarantee")
  })

  it('shows the counts, the source and the sections, and never a ticket text', () => {
    expect(text).toContain('test source')
    expect(text).toContain('unclassified (basal unavailable): 1')
    expect(text).toContain('missing')
    expect(text).toContain('Adversarial tickets')
    expect(text).toContain('Misses')
    expect(text).toContain('fa>=0.7')
    expect(text).not.toContain('text of')
    expect(text).toContain('In-sample: the default threshold and the priority rules were chosen on these same 3 tickets; treat the numbers as a demo measurement, not a validated rate.')
    expect(text).toContain("outside LM Studio's top-10 logprobs")
    expect(text).toContain('Trade-off (FN = high-priority tickets missed')
    expect(text).toMatch(/0\.9\s+2\/2\s/)
  })
})

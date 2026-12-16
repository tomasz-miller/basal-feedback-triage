import { describe, expect, it } from 'vitest'
import { TEMPLATES } from '../../src/basal/prompt.js'
import type { ChatMessage, TopLogprob, Transport } from '../../src/basal/types.js'
import { classify } from '../../src/decision/classify.js'
import { CATEGORIES, FRUSTRATIONS, QUESTIONS } from '../../src/decision/questions.js'

/**
 * Fake runtime: most mass on code A, every other offered code (except `omit`) well below it. Records the prompts.
 * With `only`, `omit` applies just to prompts of that question.
 */
function fakeTransport(
  opts: { omit?: string[]; only?: 'category' | 'frustration'; sent?: ChatMessage[][]; calls?: { n: number } } = {},
): Transport {
  return {
    kind: 'mock',
    model: () => Promise.resolve('basal-2.0-4.5b-mlx'),
    nextToken(messages: ChatMessage[]) {
      opts.sent?.push(messages)
      if (opts.calls) opts.calls.n++
      const applies = opts.only === undefined || messages[1]!.content.includes(QUESTIONS[opts.only].instructions as string)
      const codes = messages[1]!.content
        .split('\n')
        .filter((l) => /^[A-Za-z]{1,2}\. /.test(l))
        .map((l) => l.split('.')[0]!)
      const top: TopLogprob[] = codes
        .filter((c) => !(applies && opts.omit?.includes(c)))
        .map((c) => ({ token: c, logprob: c === 'A' ? -0.01 : -6 }))
      return Promise.resolve({ top, promptTokens: 100 })
    },
  }
}

describe('classify', () => {
  it('returns the first category, probabilities for every key and a bounded frustration score', async () => {
    const c = await classify('Where is my order? It has not arrived yet.', fakeTransport())
    expect(c.category).toBe(CATEGORIES[0])
    expect(c.category).toBe('where_is_my_order')
    expect(c.categoryConfidence).toBeGreaterThan(0)
    expect(c.categoryConfidence).toBeLessThanOrEqual(1)
    expect(c.categoryConfidence).toBeCloseTo(c.categoryProbs.where_is_my_order)
    expect(Object.keys(c.categoryProbs)).toEqual([
      'where_is_my_order', 'not_delivered', 'incomplete', 'wrong_item', 'damaged', 'return', 'other',
    ])
    expect(Object.keys(c.frustrationProbs)).toEqual(['calm', 'annoyed', 'frustrated', 'angry'])
    expect(Object.keys(c.frustrationProbs)).toEqual([...FRUSTRATIONS])
    expect(c.frustrationScore).toBeGreaterThanOrEqual(0)
    expect(c.frustrationScore).toBeLessThanOrEqual(3)
    expect(c.urgentProb).toBeGreaterThanOrEqual(0)
    expect(c.urgentProb).toBeLessThanOrEqual(1)
    expect(c.complete).toBe(true)
    expect(c.model).toBe('basal-2.0-4.5b-mlx')
    expect(c.latencyMs).toBeGreaterThanOrEqual(0)
  })

  it('pins the probability key shapes of noul (true/false) and score (frustration keys)', async () => {
    const c = await classify('Where is my order?', fakeTransport())
    // noul: code A is "Yes" = key 'true', so urgent leans true
    expect(c.urgentProb).toBeGreaterThan(0.5)
    // score: code A is the first level = calm
    expect(c.frustrationProbs.calm).toBeGreaterThan(c.frustrationProbs.angry)
    expect(Object.values(c.frustrationProbs).reduce((a, b) => a + b)).toBeCloseTo(1)
    expect(Object.values(c.categoryProbs).reduce((a, b) => a + b)).toBeCloseTo(1)
  })

  it('is incomplete when a category-only option code (G) is missing from the returned top logprobs', async () => {
    // Only the category question has 7 options, so G exists in no other question's prompt.
    const c = await classify('Where is my order?', fakeTransport({ omit: ['G'] }))
    expect(c.complete).toBe(false)
  })

  it('takes complete from the category question only', async () => {
    const c = await classify('Where is my order?', fakeTransport({ omit: ['D'], only: 'frustration' }))
    expect(c.complete).toBe(true)
    const incomplete = await classify('Where is my order?', fakeTransport({ omit: ['D'], only: 'category' }))
    expect(incomplete.complete).toBe(false)
  })

  it('sends the Polish prompt template for text with Polish characters', async () => {
    const sent: ChatMessage[][] = []
    await classify('Gdzie jest moje zamówienie?', fakeTransport({ sent }))
    expect(sent.length).toBeGreaterThan(0)
    for (const m of sent) expect(m[0]!.content).toBe(TEMPLATES.pl.system)
  })

  it('sends the English prompt template for plain English text', async () => {
    const sent: ChatMessage[][] = []
    await classify('Where is my order?', fakeTransport({ sent }))
    for (const m of sent) expect(m[0]!.content).toBe(TEMPLATES.en.system)
  })

  it('passes the abort signal to the engine', async () => {
    const ac = new AbortController()
    ac.abort()
    const calls = { n: 0 }
    await expect(classify('Where is my order?', fakeTransport({ calls }), ac.signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(calls.n).toBe(0)
  })
})

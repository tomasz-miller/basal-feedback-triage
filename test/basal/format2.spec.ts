// copied from basal-demo@b3c7a26 src/basal/__tests__/format2.spec.ts
import { describe, expect, it } from 'vitest'
import { plannedPrompts } from '../../src/basal/engine.js'
import { CODES, renderChatML } from '../../src/basal/prompt.js'
import type { DecisionRequest } from '../../src/basal/types.js'
import vectors from './fixtures/format2-vectors.json' with { type: 'json' }

interface Vector {
  id: string
  orders: 1 | 2
  request: DecisionRequest
  prompts: { question: string; label: string | null; option_order: number[]; prompt: string }[]
}

describe('prompt format 2 (rkinas/basal v2.0.0 docs/format2_vectors.jsonl)', () => {
  it('has the 255 codes of FORMAT2.md 3.6, all distinct', () => {
    expect(CODES).toHaveLength(255)
    expect(new Set(CODES).size).toBe(255)
    expect(CODES.slice(24, 30)).toEqual(['Y', 'Z', 'AA', 'AB', 'AC', 'AD'])
    expect(CODES[CODES.length - 1]).toBe('ge')
  })

  for (const v of (vectors as unknown as { vectors: Vector[] }).vectors) {
    it(`renders ${v.id} byte for byte`, () => {
      const got = plannedPrompts(v.request, v.orders)
      expect(got.map((p) => [p.question, p.label, p.perm])).toEqual(v.prompts.map((p) => [p.question, p.label, p.option_order]))
      got.forEach((p, i) => expect(renderChatML(p.messages)).toBe(v.prompts[i]!.prompt))
    })
  }
})

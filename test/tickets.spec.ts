import { describe, expect, it } from 'vitest'
import { frustrationOf } from '../src/tickets.js'

describe('frustrationOf', () => {
  it('returns the level with the highest probability', () => {
    expect(frustrationOf({ frustrationProbs: { calm: 0.05, annoyed: 0.15, frustrated: 0.2, angry: 0.6 } })).toBe('angry')
    expect(frustrationOf({ frustrationProbs: { calm: 0.7, annoyed: 0.2, frustrated: 0.05, angry: 0.05 } })).toBe('calm')
  })

  it('takes the calmer level on a tie', () => {
    expect(frustrationOf({ frustrationProbs: { calm: 0.25, annoyed: 0.25, frustrated: 0.25, angry: 0.25 } })).toBe('calm')
  })

  it('returns null when there is no classification', () => {
    expect(frustrationOf(null)).toBeNull()
  })

  it.each([
    ['frustrationProbs is missing', {}],
    ['a level is missing', { frustrationProbs: { calm: 0.5, annoyed: 0.5 } }],
    ['a level is not a number', { frustrationProbs: { calm: 0.5, annoyed: '0.5', frustrated: 0, angry: 0 } }],
    ['a level is NaN', { frustrationProbs: { calm: Number.NaN, annoyed: 0.5, frustrated: 0, angry: 0 } }],
    ['frustrationProbs is null', { frustrationProbs: null }],
    ['the classification is not an object', 42],
  ])('returns null instead of throwing when %s', (_name, classification) => {
    expect(frustrationOf(classification as never)).toBeNull()
  })
})

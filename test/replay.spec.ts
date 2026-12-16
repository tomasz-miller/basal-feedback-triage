import { describe, expect, it } from 'vitest'
import { pace } from '../src/replay.js'

describe('pace', () => {
  it('converts tickets per second to milliseconds between sends', () => {
    expect(pace(5)).toBe(200)
    expect(pace(1)).toBe(1000)
    expect(pace(0.5)).toBe(2000)
  })

  it('rejects a rate that is not a positive finite number', () => {
    expect(() => pace(0)).toThrow()
    expect(() => pace(-1)).toThrow()
    expect(() => pace(Number.NaN)).toThrow()
    expect(() => pace(Number.POSITIVE_INFINITY)).toThrow()
  })
})

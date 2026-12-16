import { describe, expect, it } from 'vitest'
import { cleanString, normalizeReceivedAt } from '../src/messages.js'

describe('cleanString', () => {
  it('accepts a normal string, Polish diacritics and emoji', () => {
    expect(cleanString('Where is my order?')).toBe(true)
    expect(cleanString('Zażółć gęślą jaźń')).toBe(true)
    expect(cleanString('box \u{1F4E6}')).toBe(true)
  })

  it.each([
    ['a non-string', 42],
    ['an empty string', ''],
    ['a NUL character', 'a\u0000b'],
    ['a lone high surrogate', 'a\ud800'],
    ['a lone low surrogate', '\udc00a'],
  ])('rejects %s', (_name, value) => {
    expect(cleanString(value)).toBe(false)
  })
})

describe('normalizeReceivedAt', () => {
  it('normalizes a parsable string to UTC ISO', () => {
    expect(normalizeReceivedAt('2026-01-01T01:00:00+01:00')).toBe('2026-01-01T00:00:00.000Z')
  })

  it.each([
    ['an unparsable string', 'yesterday-ish'],
    ['a number', 1767225600000],
    ['a date before 1970', '1969-12-31T23:59:59Z'],
    ['a date past year 9999', '+010000-01-01T00:00:00Z'],
  ])('returns null for %s', (_name, value) => {
    expect(normalizeReceivedAt(value)).toBeNull()
  })
})

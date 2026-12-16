import { describe, expect, it } from 'vitest'
import { planReprocess } from '../../src/dlq/plan.js'

const now = () => Date.parse('2026-11-18T12:00:00.000Z')
const NOW_ISO = '2026-11-18T12:00:00.000Z'
const failed = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    id: 't-1',
    text: 'x',
    receivedAt: '2026-01-01T00:00:00.000Z',
    reason: 'classification_failed',
    error: 'LmStudioError: LM Studio 400: {"prompt":"x"}',
    ...overrides,
  })

describe('planReprocess', () => {
  it('republishes a classification_failed message with its error name', () => {
    expect(planReprocess(failed(), now)).toEqual({
      action: 'republish',
      message: { id: 't-1', text: 'x', receivedAt: '2026-01-01T00:00:00.000Z' },
      errorName: 'LmStudioError',
    })
  })

  it.each([
    ['missing', undefined],
    ['invalid', 'yesterday'],
  ])('uses the current time when receivedAt is %s', (_name, receivedAt) => {
    const plan = planReprocess(failed({ receivedAt }), now)
    expect(plan).toMatchObject({ action: 'republish', message: { receivedAt: NOW_ISO } })
  })

  it.each([
    ['has no name prefix', { error: 'non-Error value thrown' }],
    ['is missing', { error: undefined }],
  ])('has a null errorName when the error %s', (_name, overrides) => {
    expect(planReprocess(failed(overrides), now)).toMatchObject({ action: 'republish', errorName: null })
  })

  it.each(['id_conflict', 'invalid_json', 'invalid_message', 'unknown_id'])('skips a %s message', (reason) => {
    expect(planReprocess(failed({ reason }), now)).toEqual({ action: 'skip', id: 't-1', reason })
  })

  it.each([
    ['an unknown reason', { reason: 'DROP TABLE' }],
    ['a missing reason', { reason: undefined }],
  ])('skips %s as unknown_reason', (_name, overrides) => {
    expect(planReprocess(failed(overrides), now)).toEqual({ action: 'skip', id: 't-1', reason: 'unknown_reason' })
  })

  it.each(['not json', '[]', 'null'])('skips unreadable input %j', (raw) => {
    expect(planReprocess(raw, now)).toEqual({ action: 'skip', id: null, reason: 'unreadable' })
  })

  it.each([
    ['an empty text', { text: '' }, 't-1'],
    ['a NUL in the text', { text: 'a\u0000b' }, 't-1'],
    ['a non-string id', { id: 42 }, null],
  ])('skips classification_failed with %s as invalid_ticket', (_name, overrides, id) => {
    expect(planReprocess(failed(overrides), now)).toEqual({ action: 'skip', id, reason: 'invalid_ticket' })
  })

  it('never leaks the text or the error into a skip result', () => {
    const skip = planReprocess(failed({ text: 'secret text', reason: 'id_conflict', error: 'secret error' }), now)
    expect(skip.action).toBe('skip')
    expect(JSON.stringify(skip)).not.toContain('secret')
    expect(JSON.stringify(skip)).not.toContain('"error"')
    const invalid = planReprocess(failed({ text: 'secret\u0000text' }), now)
    expect(JSON.stringify(invalid)).not.toContain('secret')
  })
})

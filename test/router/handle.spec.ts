import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Classification } from '../../src/decision/classify.js'
import { handleClassified, type HandleDeps } from '../../src/router/handle.js'

const RECEIVED_AT = '2026-01-01T00:00:00.000Z'

function classification(overrides: Partial<Classification> = {}): Classification {
  return {
    category: 'damaged',
    categoryConfidence: 0.95,
    complete: true,
    categoryProbs: {
      where_is_my_order: 0.01,
      not_delivered: 0.01,
      incomplete: 0.01,
      wrong_item: 0.01,
      damaged: 0.95,
      return: 0.005,
      other: 0.005,
    },
    urgentProb: 0.1,
    frustrationProbs: { calm: 0.7, annoyed: 0.2, frustrated: 0.05, angry: 0.05 },
    frustrationScore: 0.45,
    model: 'basal-2.0-4.5b-mlx',
    latencyMs: 120,
    ...overrides,
  }
}

function event(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: 't-1',
    text: 'The vase arrived broken.',
    receivedAt: RECEIVED_AT,
    classification: classification(),
    reason: null,
    ...overrides,
  })
}

type Find = HandleDeps['db']['findRouting']
type Save = HandleDeps['db']['saveRouting']
type SaveThreshold = HandleDeps['db']['saveThreshold']
type Publish = HandleDeps['publish']

interface Harness {
  deps: HandleDeps
  find: ReturnType<typeof vi.fn<Find>>
  save: ReturnType<typeof vi.fn<Save>>
  saveThreshold: ReturnType<typeof vi.fn<SaveThreshold>>
  publish: ReturnType<typeof vi.fn<Publish>>
  /** Order in which the side effects happened. */
  calls: string[]
}

const NOT_ROUTED = { route: null, priority: null, threshold: null }

let h: Harness

function makeHarness(threshold = 0.9): Harness {
  const calls: string[] = []
  const find = vi.fn<Find>().mockResolvedValue(NOT_ROUTED)
  const save = vi.fn<Save>().mockImplementation(() => {
    calls.push('save')
    return Promise.resolve()
  })
  const saveThreshold = vi.fn<SaveThreshold>().mockImplementation(() => {
    calls.push('saveThreshold')
    return Promise.resolve()
  })
  const publish = vi.fn<Publish>().mockImplementation((topic) => {
    calls.push(`publish:${topic}`)
    return Promise.resolve()
  })
  return { deps: { db: { findRouting: find, saveRouting: save, saveThreshold }, publish, threshold }, find, save, saveThreshold, publish, calls }
}

beforeEach(() => {
  h = makeHarness()
})

describe('handleClassified', () => {
  it('routes a confident classification to its team topic and saves the routing', async () => {
    const result = await handleClassified(event(), h.deps)

    expect(result).toBe('routed')
    expect(h.save).toHaveBeenCalledWith('t-1', { route: 'orders.damaged', priority: 'normal' }, 0.9)
    expect(h.publish).toHaveBeenCalledTimes(1)
    expect(h.publish).toHaveBeenCalledWith('orders.damaged', 't-1', {
      id: 't-1',
      text: 'The vase arrived broken.',
      receivedAt: RECEIVED_AT,
      category: 'damaged',
      categoryConfidence: 0.95,
      priority: 'normal',
      frustrationScore: 0.45,
      reason: null,
    })
  })

  it('sends a low-confidence classification to human-review, keeping the priority', async () => {
    const c = classification({ categoryConfidence: 0.6, urgentProb: 0.8 })
    const result = await handleClassified(event({ classification: c }), h.deps)

    expect(result).toBe('routed')
    expect(h.save).toHaveBeenCalledWith('t-1', { route: 'human-review', priority: 'high' }, 0.9)
    expect(h.publish).toHaveBeenCalledWith('human-review', 't-1', expect.objectContaining({ category: 'damaged', priority: 'high' }))
  })

  it('sends category other to human-review even when confident', async () => {
    const c = classification({ category: 'other', categoryConfidence: 0.99 })
    await handleClassified(event({ classification: c }), h.deps)
    expect(h.save).toHaveBeenCalledWith('t-1', { route: 'human-review', priority: 'normal' }, 0.9)
    expect(h.publish).toHaveBeenCalledWith('human-review', 't-1', expect.anything())
  })

  it('routes a missing classification to human-review with normal priority, a null category and the reason', async () => {
    const result = await handleClassified(event({ classification: null, reason: 'basal_unavailable' }), h.deps)

    expect(result).toBe('routed')
    expect(h.save).toHaveBeenCalledWith('t-1', { route: 'human-review', priority: 'normal' }, 0.9)
    expect(h.publish).toHaveBeenCalledWith('human-review', 't-1', {
      id: 't-1',
      text: 'The vase arrived broken.',
      receivedAt: RECEIVED_AT,
      category: null,
      categoryConfidence: null,
      priority: 'normal',
      frustrationScore: null,
      reason: 'basal_unavailable',
    })
  })

  it('publishes BEFORE it updates the row, so a crash in between duplicates instead of losing the routing', async () => {
    await handleClassified(event(), h.deps)
    expect(h.calls).toEqual(['publish:orders.damaged', 'save'])
  })

  it('does not update the row when the publish fails, and rethrows so the message is not committed', async () => {
    h.publish.mockRejectedValue(new Error('broker down'))
    await expect(handleClassified(event(), h.deps)).rejects.toThrow('broker down')
    expect(h.save).not.toHaveBeenCalled()
  })

  it('rethrows a failing update so the message is redelivered', async () => {
    h.save.mockRejectedValue(new Error('db down'))
    await expect(handleClassified(event(), h.deps)).rejects.toThrow('db down')
  })

  it('is unchanged, with no publish and no update, when route, priority and threshold match the stored ones', async () => {
    h.find.mockResolvedValue({ route: 'orders.damaged', priority: 'normal', threshold: 0.9 })

    const result = await handleClassified(event(), h.deps)

    expect(result).toBe('unchanged')
    expect(h.publish).not.toHaveBeenCalled()
    expect(h.save).not.toHaveBeenCalled()
    expect(h.saveThreshold).not.toHaveBeenCalled()
  })

  it('a duplicate of the same event is routed once: the second delivery is unchanged', async () => {
    h.find.mockResolvedValueOnce(NOT_ROUTED).mockResolvedValueOnce({ route: 'orders.damaged', priority: 'normal', threshold: 0.9 })

    expect(await handleClassified(event(), h.deps)).toBe('routed')
    expect(await handleClassified(event(), h.deps)).toBe('unchanged')
    expect(h.publish).toHaveBeenCalledTimes(1)
    expect(h.save).toHaveBeenCalledTimes(1)
  })

  it('re-routes to the new topic when a lower threshold changes the route', async () => {
    // Stored under 0.9: confidence 0.85 went to a human.
    h.find.mockResolvedValue({ route: 'human-review', priority: 'normal', threshold: 0.9 })
    h = { ...h, deps: { ...h.deps, threshold: 0.8 } }
    const c = classification({ categoryConfidence: 0.85 })

    const result = await handleClassified(event({ classification: c }), h.deps)

    expect(result).toBe('routed')
    expect(h.save).toHaveBeenCalledWith('t-1', { route: 'orders.damaged', priority: 'normal' }, 0.8)
    expect(h.publish).toHaveBeenCalledWith('orders.damaged', 't-1', expect.anything())
    expect(h.calls).toEqual(['publish:orders.damaged', 'save'])
  })

  it('re-routes when only the priority changed', async () => {
    h.find.mockResolvedValue({ route: 'orders.damaged', priority: 'high', threshold: 0.9 })
    expect(await handleClassified(event(), h.deps)).toBe('routed')
    expect(h.publish).toHaveBeenCalledTimes(1)
  })

  it('records only the threshold, and publishes nothing, when route and priority are unchanged', async () => {
    h.find.mockResolvedValue({ route: 'orders.damaged', priority: 'normal', threshold: 0.95 })

    const result = await handleClassified(event(), h.deps)

    expect(result).toBe('unchanged')
    expect(h.publish).not.toHaveBeenCalled()
    expect(h.save).not.toHaveBeenCalled()
    expect(h.saveThreshold).toHaveBeenCalledWith('t-1', 0.9)
  })

  it('rethrows a failing threshold update so the message is redelivered', async () => {
    h.find.mockResolvedValue({ route: 'orders.damaged', priority: 'normal', threshold: 0.95 })
    h.saveThreshold.mockRejectedValue(new Error('db down'))
    await expect(handleClassified(event(), h.deps)).rejects.toThrow('db down')
  })

  it('dead-letters an id with no stored row as unknown_id, without publishing to a team topic', async () => {
    h.find.mockResolvedValue(null)

    const result = await handleClassified(event(), h.deps)

    expect(result).toBe('dlq')
    expect(h.save).not.toHaveBeenCalled()
    expect(h.publish).toHaveBeenCalledTimes(1)
    expect(h.publish).toHaveBeenCalledWith('feedback.dlq', 't-1', expect.objectContaining({ id: 't-1', reason: 'unknown_id' }))
  })

  it('logs one event per message without the ticket text', async () => {
    const log = vi.fn()
    await handleClassified(event(), { ...h.deps, log })
    expect(log).toHaveBeenCalledWith({ id: 't-1', outcome: 'routed', route: 'orders.damaged', priority: 'normal', threshold: 0.9 })
    expect(JSON.stringify(log.mock.calls)).not.toContain('vase')
  })

  describe('malformed input goes to the DLQ without touching the database', () => {
    async function expectDlq(raw: string, reason: string, id?: string) {
      // Several inputs are checked per test: count only the calls of this one.
      h.find.mockClear()
      h.save.mockClear()
      h.publish.mockClear()
      const result = await handleClassified(raw, h.deps)
      expect(result).toBe('dlq')
      expect(h.find).not.toHaveBeenCalled()
      expect(h.save).not.toHaveBeenCalled()
      expect(h.publish).toHaveBeenCalledTimes(1)
      const [topic, key, payload] = h.publish.mock.calls[0]!
      expect(topic).toBe('feedback.dlq')
      expect(key).toBe(id ?? '')
      expect(payload).toMatchObject({ reason, raw })
      expect(payload).toHaveProperty('error')
      if (id !== undefined) expect(payload).toHaveProperty('id', id)
    }

    it('not JSON', async () => {
      await expectDlq('{not json', 'invalid_json')
    })
    it('JSON that is not an object', async () => {
      await expectDlq('[1,2]', 'invalid_message')
      await expectDlq('null', 'invalid_message')
    })
    it('missing or invalid id', async () => {
      await expectDlq(event({ id: undefined }), 'invalid_message')
      await expectDlq(event({ id: '' }), 'invalid_message')
      await expectDlq(event({ id: 7 }), 'invalid_message')
    })
    it('missing text or receivedAt', async () => {
      await expectDlq(event({ text: undefined }), 'invalid_message', 't-1')
      await expectDlq(event({ receivedAt: 'yesterday' }), 'invalid_message', 't-1')
    })
    it('a classification of the wrong shape', async () => {
      await expectDlq(event({ classification: 'damaged' }), 'invalid_message', 't-1')
      await expectDlq(event({ classification: classification({ category: 'bogus' as never }) }), 'invalid_message', 't-1')
      await expectDlq(event({ classification: { ...classification(), categoryConfidence: '0.9' } }), 'invalid_message', 't-1')
      await expectDlq(event({ classification: { ...classification(), frustrationProbs: null } }), 'invalid_message', 't-1')
      await expectDlq(event({ classification: { ...classification(), urgentProb: null } }), 'invalid_message', 't-1')
      await expectDlq(event({ classification: { ...classification(), frustrationScore: 'x' } }), 'invalid_message', 't-1')
    })
    it('a probability outside 0..1', async () => {
      await expectDlq(event({ classification: classification({ categoryConfidence: 1.5 }) }), 'invalid_message', 't-1')
      await expectDlq(event({ classification: classification({ urgentProb: -0.1 }) }), 'invalid_message', 't-1')
      await expectDlq(event({ classification: classification({ urgentProb: 2 }) }), 'invalid_message', 't-1')
      const probs = { calm: 0.7, annoyed: 0.2, frustrated: 0.05, angry: 0.05 }
      await expectDlq(event({ classification: classification({ frustrationProbs: { ...probs, angry: 1.2 } }) }), 'invalid_message', 't-1')
      await expectDlq(event({ classification: classification({ frustrationProbs: { ...probs, calm: -1 } }) }), 'invalid_message', 't-1')
      await expectDlq(event({ classification: { ...classification(), frustrationProbs: { frustrated: 0.1, angry: 0.1 } } }), 'invalid_message', 't-1')
    })
    it('a missing classification without the basal_unavailable reason, or the reason next to a classification', async () => {
      await expectDlq(event({ classification: null, reason: null }), 'invalid_message', 't-1')
      await expectDlq(event({ reason: 'basal_unavailable' }), 'invalid_message', 't-1')
      await expectDlq(event({ classification: null, reason: 'other' }), 'invalid_message', 't-1')
    })
  })

  it('does not put the ticket text into the DLQ payload of unknown_id', async () => {
    h.find.mockResolvedValue(null)
    await handleClassified(event(), h.deps)
    expect(JSON.stringify(h.publish.mock.calls[0])).not.toContain('vase')
  })
})

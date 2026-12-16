import { beforeEach, describe, expect, it, vi } from 'vitest'
import { UnsupportedModelError } from '../../src/basal/profiles.js'
import { LmStudioError } from '../../src/basal/transport/lmstudio.js'
import { NotRecordedError } from '../../src/basal/transport/mock.js'
import { handleReceived, isRejectedRequest, isTransient, type HandleDeps } from '../../src/classifier/handle.js'
import type { Classification } from '../../src/decision/classify.js'

const MAX_WAIT_MS = 900_000
const RECEIVED_AT = '2026-01-01T00:00:00.000Z'
const RECEIVED_MS = Date.parse(RECEIVED_AT)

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

function message(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ id: 't-1', text: 'The vase arrived broken.', receivedAt: RECEIVED_AT, ...overrides })
}

type Classify = HandleDeps['classify']
type Save = HandleDeps['db']['saveClassification']
type Find = HandleDeps['db']['findClassification']
type Publish = HandleDeps['publish']
type Sleep = HandleDeps['sleep']

interface Harness {
  deps: HandleDeps
  classify: ReturnType<typeof vi.fn<Classify>>
  save: ReturnType<typeof vi.fn<Save>>
  find: ReturnType<typeof vi.fn<Find>>
  publish: ReturnType<typeof vi.fn<Publish>>
  sleep: ReturnType<typeof vi.fn<Sleep>>
  clock: { now: number }
}

let h: Harness

function makeHarness(): Harness {
  // The fake clock only moves when sleep() is called, as if the wait really happened.
  const clock = { now: RECEIVED_MS + 1000 }
  const classifyFn = vi.fn<Classify>().mockResolvedValue(classification())
  const save = vi.fn<Save>().mockResolvedValue(true)
  const find = vi.fn<Find>().mockResolvedValue(null)
  const publish = vi.fn<Publish>().mockResolvedValue(undefined)
  const sleep = vi.fn<Sleep>().mockImplementation((ms) => {
    clock.now += ms
    return Promise.resolve()
  })
  const deps: HandleDeps = {
    classify: classifyFn,
    db: { saveClassification: save, findClassification: find },
    publish,
    sleep,
    now: () => clock.now,
    maxWaitMs: MAX_WAIT_MS,
    callTimeoutMs: 30_000,
  }
  return { deps, classify: classifyFn, save, find, publish, sleep, clock }
}

beforeEach(() => {
  h = makeHarness()
})

describe('handleReceived', () => {
  it('classifies, saves once and publishes feedback.classified once', async () => {
    const c = classification()
    h.classify.mockResolvedValue(c)

    const result = await handleReceived(message(), h.deps)

    expect(result).toBe('classified')
    expect(h.save).toHaveBeenCalledTimes(1)
    expect(h.save).toHaveBeenCalledWith('t-1', 'The vase arrived broken.', RECEIVED_AT, c, null)
    expect(h.publish).toHaveBeenCalledTimes(1)
    expect(h.publish).toHaveBeenCalledWith('feedback.classified', 't-1', {
      id: 't-1',
      text: 'The vase arrived broken.',
      receivedAt: RECEIVED_AT,
      classification: c,
      reason: null,
    })
    expect(h.sleep).not.toHaveBeenCalled()
  })

  it('gives every attempt an abort signal that fires after the call timeout', async () => {
    let seen: AbortSignal | undefined
    h.classify.mockImplementation((_text, signal) => {
      seen = signal
      return Promise.resolve(classification())
    })
    await handleReceived(message(), { ...h.deps, callTimeoutMs: 50 })
    expect(seen).toBeInstanceOf(AbortSignal)
    expect(seen?.aborted).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(seen?.aborted).toBe(true)
    expect((seen?.reason as Error).name).toBe('TimeoutError')
  })

  const STORED_AT = '2025-12-31T23:00:00.000Z'
  const STORED_TEXT = 'The vase arrived broken.'

  it('replays a stored record without calling Basal, publishing the STORED text and receivedAt', async () => {
    const stored = classification({ category: 'return' })
    h.find.mockResolvedValue({ text: STORED_TEXT, receivedAt: STORED_AT, classification: stored, reason: null })

    // Same text posted again later: the incoming receivedAt differs from the stored one.
    const result = await handleReceived(message(), h.deps)

    expect(result).toBe('replayed')
    expect(h.classify).not.toHaveBeenCalled()
    expect(h.save).not.toHaveBeenCalled()
    expect(h.publish).toHaveBeenCalledTimes(1)
    expect(h.publish).toHaveBeenCalledWith('feedback.classified', 't-1', {
      id: 't-1',
      text: STORED_TEXT,
      receivedAt: STORED_AT,
      classification: stored,
      reason: null,
    })
  })

  it('sends the same id with a different text to the DLQ as id_conflict and publishes nothing classified', async () => {
    h.find.mockResolvedValue({ text: STORED_TEXT, receivedAt: STORED_AT, classification: classification(), reason: null })
    const other = 'A completely different text'

    const result = await handleReceived(message({ text: other }), h.deps)

    expect(result).toBe('dlq')
    expect(h.classify).not.toHaveBeenCalled()
    expect(h.save).not.toHaveBeenCalled()
    expect(h.publish).toHaveBeenCalledTimes(1)
    const [topic, key, value] = h.publish.mock.calls[0] ?? []
    expect(topic).toBe('feedback.dlq')
    expect(key).toBe('t-1')
    expect(value).toEqual({ id: 't-1', reason: 'id_conflict', error: expect.any(String) as string })
    // Neither text is copied into the DLQ message.
    expect(JSON.stringify(value)).not.toContain(other)
    expect(JSON.stringify(value)).not.toContain(STORED_TEXT)
  })

  it('replays a stored basal_unavailable record with a null classification', async () => {
    h.find.mockResolvedValue({ text: STORED_TEXT, receivedAt: STORED_AT, classification: null, reason: 'basal_unavailable' })

    const result = await handleReceived(message(), h.deps)

    expect(result).toBe('replayed')
    expect(h.classify).not.toHaveBeenCalled()
    expect(h.publish).toHaveBeenCalledWith('feedback.classified', 't-1', {
      id: 't-1',
      text: STORED_TEXT,
      receivedAt: STORED_AT,
      classification: null,
      reason: 'basal_unavailable',
    })
  })

  describe('when the insert wrote no row (another consumer saved the id first)', () => {
    it('publishes the STORED record, not its own classification', async () => {
      h.save.mockResolvedValue(false)
      h.find.mockResolvedValueOnce(null)
      const winner = classification({ category: 'return' })
      h.find.mockResolvedValueOnce({ text: STORED_TEXT, receivedAt: STORED_AT, classification: winner, reason: null })

      const result = await handleReceived(message(), h.deps)

      expect(result).toBe('replayed')
      expect(h.find).toHaveBeenCalledTimes(2)
      expect(h.publish).toHaveBeenCalledTimes(1)
      expect(h.publish).toHaveBeenCalledWith('feedback.classified', 't-1', {
        id: 't-1',
        text: STORED_TEXT,
        receivedAt: STORED_AT,
        classification: winner,
        reason: null,
      })
    })

    it('sends a different stored text to the DLQ as id_conflict and publishes nothing classified', async () => {
      h.save.mockResolvedValue(false)
      h.find.mockResolvedValueOnce(null)
      h.find.mockResolvedValueOnce({ text: 'someone else wrote this', receivedAt: STORED_AT, classification: classification(), reason: null })

      const result = await handleReceived(message(), h.deps)

      expect(result).toBe('dlq')
      expect(h.publish).toHaveBeenCalledTimes(1)
      const [topic, key, value] = h.publish.mock.calls[0] ?? []
      expect(topic).toBe('feedback.dlq')
      expect(key).toBe('t-1')
      expect(value).toEqual({ id: 't-1', reason: 'id_conflict', error: expect.any(String) as string })
    })

    it('does the same for the basal_unavailable save', async () => {
      h.save.mockResolvedValue(false)
      h.classify.mockRejectedValue(new LmStudioError('down'))
      h.clock.now = RECEIVED_MS + MAX_WAIT_MS
      h.find.mockResolvedValueOnce(null)
      const winner = classification()
      h.find.mockResolvedValueOnce({ text: STORED_TEXT, receivedAt: STORED_AT, classification: winner, reason: null })

      const result = await handleReceived(message(), h.deps)

      expect(result).toBe('replayed')
      expect(h.publish).toHaveBeenCalledTimes(1)
      expect(h.publish).toHaveBeenCalledWith('feedback.classified', 't-1', expect.objectContaining({ classification: winner, reason: null }))
    })

    it('throws (nothing committed) when the row cannot be read back', async () => {
      h.save.mockResolvedValue(false)
      await expect(handleReceived(message(), h.deps)).rejects.toThrow(/cannot be read back/)
      expect(h.publish).not.toHaveBeenCalled()
    })
  })

  describe('malformed messages go to the DLQ and never to Basal', () => {
    it.each([
      ['not JSON', 'this is {not json', 'invalid_json'],
      ['a JSON array', '[1,2]', 'invalid_message'],
      ['JSON null', 'null', 'invalid_message'],
      ['a missing text', JSON.stringify({ id: 't-1', receivedAt: RECEIVED_AT }), 'invalid_message'],
      ['a non-string text', message({ text: 42 }), 'invalid_message'],
      ['an empty text', message({ text: '' }), 'invalid_message'],
      ['a NUL character in the text (Postgres rejects it)', message({ text: 'a\u0000b' }), 'invalid_message'],
      ['a lone surrogate in the text (Postgres would alter it)', message({ text: 'a\ud800' }), 'invalid_message'],
      ['a missing id', JSON.stringify({ text: 'x', receivedAt: RECEIVED_AT }), 'invalid_message'],
      ['an empty id', message({ id: '' }), 'invalid_message'],
      ['a NUL character in the id', message({ id: 'a\u0000b' }), 'invalid_message'],
      ['a missing receivedAt', JSON.stringify({ id: 't-1', text: 'x' }), 'invalid_message'],
      ['an unparsable receivedAt', message({ receivedAt: 'yesterday-ish' }), 'invalid_message'],
      ['a numeric receivedAt', message({ receivedAt: 1767225600000 }), 'invalid_message'],
    ])('%s', async (_name, raw, reason) => {
      const result = await handleReceived(raw, h.deps)

      expect(result).toBe('dlq')
      expect(h.classify).not.toHaveBeenCalled()
      expect(h.find).not.toHaveBeenCalled()
      expect(h.save).not.toHaveBeenCalled()
      expect(h.publish).toHaveBeenCalledTimes(1)
      const [topic, , value] = h.publish.mock.calls[0] ?? []
      expect(topic).toBe('feedback.dlq')
      expect(value).toEqual(expect.objectContaining({ raw, reason, error: expect.any(String) as string }))
    })

    it('keys the DLQ message by id when the id is known, and never includes a stack', async () => {
      await handleReceived(message({ text: 7 }), h.deps)
      const [topic, key, value] = h.publish.mock.calls[0] ?? []
      expect(topic).toBe('feedback.dlq')
      expect(key).toBe('t-1')
      expect((value as { id?: string }).id).toBe('t-1')
      expect(JSON.stringify(value)).not.toMatch(/\bat .*\(/)
    })

    it('truncates an oversized raw payload so the DLQ message stays publishable', async () => {
      await handleReceived('x'.repeat(500_000), h.deps)
      const value = h.publish.mock.calls[0]?.[2] as { raw: string }
      expect(value.raw.length).toBeLessThan(500_000)
      expect(value.raw.length).toBeGreaterThan(0)
    })

    it('does not put a JSON parser message (which quotes the payload) into error', async () => {
      await handleReceived('secret customer words {', h.deps)
      const value = h.publish.mock.calls[0]?.[2] as { error: string }
      expect(value.error).not.toContain('secret')
    })
  })

  describe('transient Basal failures', () => {
    it('retries with 1 s then 2 s pauses and then classifies, never touching the DLQ', async () => {
      h.classify
        .mockRejectedValueOnce(new LmStudioError('LM Studio server not reachable'))
        .mockRejectedValueOnce(new LmStudioError('LM Studio server not reachable'))
        .mockResolvedValue(classification())

      const result = await handleReceived(message(), h.deps)

      expect(result).toBe('classified')
      expect(h.classify).toHaveBeenCalledTimes(3)
      expect(h.sleep.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000])
      expect(h.save).toHaveBeenCalledTimes(1)
      expect(h.publish.mock.calls.map(([topic]) => topic)).toEqual(['feedback.classified'])
    })

    it('backs off 1, 2, 4, 8, 16, 30 s and then stays at the 30 s ceiling', async () => {
      for (let i = 0; i < 7; i++) h.classify.mockRejectedValueOnce(new LmStudioError('down'))

      const result = await handleReceived(message(), h.deps)

      expect(result).toBe('classified')
      expect(h.sleep.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000])
    })

    it('treats a call timeout and a network failure as transient', async () => {
      h.classify
        .mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValue(classification())

      expect(await handleReceived(message(), h.deps)).toBe('classified')
      expect(h.sleep).toHaveBeenCalledTimes(2)
      expect(h.publish.mock.calls.map(([topic]) => topic)).toEqual(['feedback.classified'])
    })

    it('gives up after maxWaitMs from receivedAt: saves without classification and publishes it as unavailable', async () => {
      h.classify.mockRejectedValue(new LmStudioError('down'))

      const result = await handleReceived(message(), h.deps)

      expect(result).toBe('unavailable')
      expect(h.clock.now - RECEIVED_MS).toBeGreaterThanOrEqual(MAX_WAIT_MS)
      // The age is checked only after a failure and the wait is not overshot by more than one 30 s step.
      expect(h.clock.now - RECEIVED_MS).toBeLessThan(MAX_WAIT_MS + 30_000 + 1000)
      expect(h.save).toHaveBeenCalledTimes(1)
      expect(h.save).toHaveBeenCalledWith('t-1', 'The vase arrived broken.', RECEIVED_AT, null, 'basal_unavailable')
      expect(h.publish).toHaveBeenCalledTimes(1)
      expect(h.publish).toHaveBeenCalledWith('feedback.classified', 't-1', {
        id: 't-1',
        text: 'The vase arrived broken.',
        receivedAt: RECEIVED_AT,
        classification: null,
        reason: 'basal_unavailable',
      })
    })

    it('classifies a ticket older than maxWaitMs normally when Basal answers on the first try (backlog after an outage)', async () => {
      h.clock.now = RECEIVED_MS + 10 * MAX_WAIT_MS

      const result = await handleReceived(message(), h.deps)

      expect(result).toBe('classified')
      expect(h.sleep).not.toHaveBeenCalled()
      expect(h.save).toHaveBeenCalledWith('t-1', expect.any(String), RECEIVED_AT, expect.objectContaining({ category: 'damaged' }), null)
    })

    it('gives up after a single failure when the ticket is already older than maxWaitMs', async () => {
      h.clock.now = RECEIVED_MS + 2 * MAX_WAIT_MS
      h.classify.mockRejectedValue(new LmStudioError('down'))

      const result = await handleReceived(message(), h.deps)

      expect(result).toBe('unavailable')
      expect(h.classify).toHaveBeenCalledTimes(1)
      expect(h.sleep).not.toHaveBeenCalled()
    })

    it('does not swallow a failing sleep (the caller aborts the wait on shutdown) and saves nothing', async () => {
      h.classify.mockRejectedValue(new LmStudioError('down'))
      h.sleep.mockRejectedValue(new Error('shutting down'))

      await expect(handleReceived(message(), h.deps)).rejects.toThrow('shutting down')
      expect(h.save).not.toHaveBeenCalled()
      expect(h.publish).not.toHaveBeenCalled()
    })
  })

  describe('permanent failures', () => {
    it('sends NotRecordedError to the DLQ after one attempt without sleeping', async () => {
      h.classify.mockRejectedValue(new NotRecordedError())

      const result = await handleReceived(message(), h.deps)

      expect(result).toBe('dlq')
      expect(h.classify).toHaveBeenCalledTimes(1)
      expect(h.sleep).not.toHaveBeenCalled()
      expect(h.save).not.toHaveBeenCalled()
      expect(h.publish).toHaveBeenCalledTimes(1)
      const [topic, key, value] = h.publish.mock.calls[0] ?? []
      expect(topic).toBe('feedback.dlq')
      expect(key).toBe('t-1')
      expect(value).toEqual({
        id: 't-1',
        text: 'The vase arrived broken.',
        receivedAt: RECEIVED_AT,
        reason: 'classification_failed',
        error: expect.stringContaining('NotRecordedError') as string,
      })
    })

    it('rethrows UnsupportedModelError (wrong model loaded: fatal, not a ticket problem) without DLQ, save or sleep', async () => {
      h.classify.mockRejectedValue(new UnsupportedModelError('No profile for model "x"'))

      await expect(handleReceived(message(), h.deps)).rejects.toBeInstanceOf(UnsupportedModelError)
      expect(h.sleep).not.toHaveBeenCalled()
      expect(h.save).not.toHaveBeenCalled()
      expect(h.publish).not.toHaveBeenCalled()
    })

    it('sends any other error to the DLQ immediately', async () => {
      h.classify.mockRejectedValue(new Error('Basal returned an unexpected answer shape'))

      expect(await handleReceived(message(), h.deps)).toBe('dlq')
      expect(h.sleep).not.toHaveBeenCalled()
    })

    it('does not look at a stack or cause in the DLQ error', async () => {
      h.classify.mockRejectedValue(new Error('boom', { cause: new Error('secret cause') }))

      await handleReceived(message(), h.deps)

      const value = h.publish.mock.calls[0]?.[2] as { error: string }
      expect(value.error).toBe('Error: boom')
    })
  })

  describe('infrastructure failures propagate so that the caller does not commit', () => {
    it('findClassification failing', async () => {
      h.find.mockRejectedValue(new Error('db down'))
      await expect(handleReceived(message(), h.deps)).rejects.toThrow('db down')
      expect(h.classify).not.toHaveBeenCalled()
    })

    it('saveClassification failing', async () => {
      h.save.mockRejectedValue(new Error('db down'))
      await expect(handleReceived(message(), h.deps)).rejects.toThrow('db down')
      expect(h.publish).not.toHaveBeenCalled()
    })

    it('publish failing after the save (the redelivery then replays from the stored record)', async () => {
      h.publish.mockRejectedValue(new Error('broker down'))
      await expect(handleReceived(message(), h.deps)).rejects.toThrow('broker down')
      expect(h.save).toHaveBeenCalledTimes(1)
    })

    it('DLQ publish failing', async () => {
      h.publish.mockRejectedValue(new Error('broker down'))
      await expect(handleReceived('not json', h.deps)).rejects.toThrow('broker down')
    })
  })

  it('reports the outcome through the optional log hook without the ticket text', async () => {
    const log = vi.fn<(event: Record<string, unknown>) => void>()
    h.classify.mockRejectedValueOnce(new LmStudioError('down')).mockResolvedValue(classification())

    await handleReceived(message(), { ...h.deps, log })

    const events = log.mock.calls.map(([event]) => event)
    expect(events.at(-1)).toEqual(expect.objectContaining({ id: 't-1', outcome: 'classified', attempts: 2 }))
    expect(JSON.stringify(events)).not.toContain('vase')
  })
})

describe('LM Studio rejections', () => {
  const rejection = (status: number) => new LmStudioError(`LM Studio ${status}: bad request`, status)

  it('sends the ticket to the DLQ after 3 consecutive 400', async () => {
    const log = vi.fn<(event: Record<string, unknown>) => void>()
    h.classify.mockRejectedValue(rejection(400))
    expect(await handleReceived(message(), { ...h.deps, log })).toBe('dlq')
    const events = log.mock.calls.map(([event]) => event)
    expect(events.at(-1)).toEqual(
      expect.objectContaining({ id: 't-1', outcome: 'dlq', reason: 'classification_failed', errorName: 'LmStudioError', attempts: 3 }),
    )
    expect(JSON.stringify(events)).not.toContain('vase')
    expect(h.classify).toHaveBeenCalledTimes(3)
    expect(h.sleep).toHaveBeenCalledTimes(2)
    expect(h.save).not.toHaveBeenCalled()
    expect(h.publish).toHaveBeenCalledTimes(1)
    expect(h.publish).toHaveBeenCalledWith('feedback.dlq', 't-1', {
      id: 't-1',
      text: 'The vase arrived broken.',
      receivedAt: RECEIVED_AT,
      reason: 'classification_failed',
      error: expect.any(String) as string,
    })
  })

  it('starts counting rejections after an earlier transient failure', async () => {
    const log = vi.fn<(event: Record<string, unknown>) => void>()
    h.classify.mockRejectedValueOnce(new LmStudioError('down', 503)).mockRejectedValue(rejection(400))
    expect(await handleReceived(message(), { ...h.deps, log })).toBe('dlq')
    expect(h.classify).toHaveBeenCalledTimes(4)
    expect(log.mock.calls.map(([event]) => event).at(-1)).toEqual(
      expect.objectContaining({ outcome: 'dlq', reason: 'classification_failed', attempts: 4 }),
    )
  })

  it('sends an old ticket to the DLQ, not to basal_unavailable, on a 400', async () => {
    h.clock.now = RECEIVED_MS + MAX_WAIT_MS
    h.classify.mockRejectedValue(rejection(400))
    expect(await handleReceived(message(), h.deps)).toBe('dlq')
    expect(h.classify).toHaveBeenCalledTimes(3)
    expect(h.save).not.toHaveBeenCalled()
  })

  it('sends the ticket to the DLQ after 3 consecutive 413', async () => {
    h.classify.mockRejectedValue(rejection(413))
    expect(await handleReceived(message(), h.deps)).toBe('dlq')
    expect(h.classify).toHaveBeenCalledTimes(3)
  })

  it('classifies when a 400 is followed by success', async () => {
    h.classify.mockRejectedValueOnce(rejection(400)).mockResolvedValueOnce(classification())
    expect(await handleReceived(message(), h.deps)).toBe('classified')
    expect(h.classify).toHaveBeenCalledTimes(2)
  })

  it('resets the count after a non-client failure', async () => {
    h.classify
      .mockRejectedValueOnce(rejection(400))
      .mockRejectedValueOnce(rejection(400))
      .mockRejectedValueOnce(rejection(503))
      .mockRejectedValueOnce(rejection(400))
      .mockRejectedValueOnce(rejection(400))
      .mockResolvedValueOnce(classification())
    expect(await handleReceived(message(), h.deps)).toBe('classified')
    expect(h.classify).toHaveBeenCalledTimes(6)
  })

  it.each([401, 403, 404, 408, 422, 429, 500, 503, undefined])('treats status %s as transient', async (status) => {
    h.clock.now = RECEIVED_MS + MAX_WAIT_MS
    h.classify.mockRejectedValue(new LmStudioError('x', status))
    expect(await handleReceived(message(), h.deps)).toBe('unavailable')
    expect(h.classify).toHaveBeenCalledTimes(1)
  })
})

describe('isTransient', () => {
  it.each([
    ['LmStudioError', new LmStudioError('down')],
    ['TypeError fetch failed', new TypeError('fetch failed')],
    ['TypeError with a network cause', new TypeError('terminated', { cause: Object.assign(new Error('x'), { code: 'ECONNRESET' }) })],
    ['TimeoutError DOMException', new DOMException('timed out', 'TimeoutError')],
    ['AbortError DOMException', new DOMException('aborted', 'AbortError')],
    ['Error named TimeoutError', Object.assign(new Error('t'), { name: 'TimeoutError' })],
  ])('%s is transient', (_name, err) => {
    expect(isTransient(err)).toBe(true)
  })

  it.each([
    ['NotRecordedError', new NotRecordedError()],
    ['UnsupportedModelError', new UnsupportedModelError('no profile')],
    ['plain Error', new Error('x')],
    ['SyntaxError', new SyntaxError('bad json')],
    ['TypeError that is not a network failure', new TypeError('x is not a function')],
    ['a string', 'fetch failed'],
    ['null', null],
    ['undefined', undefined],
  ])('%s is permanent', (_name, err) => {
    expect(isTransient(err)).toBe(false)
  })
})

describe('isRejectedRequest', () => {
  it.each([400, 413])('status %s is a rejection', (status) => {
    expect(isRejectedRequest(new LmStudioError('x', status))).toBe(true)
  })

  it.each([399, 401, 404, 408, 422, 429, 499, 500, undefined])('status %s is not a rejection', (status) => {
    expect(isRejectedRequest(new LmStudioError('x', status))).toBe(false)
  })

  it('ignores errors that are not LmStudioError', () => {
    expect(isRejectedRequest({ status: 400 })).toBe(false)
    expect(isRejectedRequest(Object.assign(new Error('x'), { status: 400 }))).toBe(false)
  })
})

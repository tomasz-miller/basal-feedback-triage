import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/api/app.js'

type Publish = (topic: string, key: string, value: unknown) => Promise<void>

describe('POST /feedback', () => {
  let publish: ReturnType<typeof vi.fn<Publish>>
  let app: FastifyInstance

  beforeEach(() => {
    publish = vi.fn<Publish>().mockResolvedValue(undefined)
    app = buildApp({ publish, tickets: () => Promise.resolve([]) }, { logger: false, allowedHosts: ['localhost:3000'] })
  })

  afterEach(async () => {
    await app.close()
  })

  function post(payload: unknown) {
    return app.inject({ method: 'POST', url: '/feedback', payload: payload as object, headers: { host: 'localhost:3000' } })
  }

  it('accepts a valid ticket and publishes it to feedback.received', async () => {
    const before = Date.now()
    const response = await post({ id: 't-1', text: 'Where is my order?' })
    const after = Date.now()

    expect(response.statusCode).toBe(202)
    expect(response.json()).toEqual({ id: 't-1' })
    expect(publish).toHaveBeenCalledTimes(1)
    const [topic, key, value] = publish.mock.calls[0] ?? []
    expect(topic).toBe('feedback.received')
    expect(key).toBe('t-1')
    expect(value).toEqual({ id: 't-1', text: 'Where is my order?', receivedAt: expect.any(String) as string })
    const receivedAt = (value as { receivedAt: string }).receivedAt
    expect(new Date(receivedAt).toISOString()).toBe(receivedAt)
    expect(Date.parse(receivedAt)).toBeGreaterThanOrEqual(before)
    expect(Date.parse(receivedAt)).toBeLessThanOrEqual(after)
  })

  it('rejects a client-supplied receivedAt (the API sets it)', async () => {
    const response = await post({ id: 't-1', text: 'hi', receivedAt: '2020-01-01T00:00:00.000Z' })
    expect(response.statusCode).toBe(400)
    expect(publish).not.toHaveBeenCalled()
  })

  it.each([
    ['missing text', { id: 't-1' }],
    ['missing id', { text: 'hi' }],
    ['empty id', { id: '', text: 'hi' }],
    ['id with disallowed characters', { id: 'a b/c', text: 'hi' }],
    ['id longer than 100 characters', { id: 'a'.repeat(101), text: 'hi' }],
    ['empty text', { id: 't-1', text: '' }],
    ['text longer than 5000 characters', { id: 't-1', text: 'x'.repeat(5001) }],
    ['non-string text', { id: 't-1', text: 42 }],
    ['extra field', { id: 't-1', text: 'hi', extra: true }],
  ])('rejects %s with 400 and does not publish', async (_name, body) => {
    const response = await post(body)
    expect(response.statusCode).toBe(400)
    expect(publish).not.toHaveBeenCalled()
  })

  it.each([
    ['a NUL character', 'x\u0000y'],
    ['a lone high surrogate', 'a\ud800'],
    ['a lone low surrogate', '\udc00a'],
  ])('rejects a text with %s with 400 and does not publish', async (_name, text) => {
    const response = await post({ id: 't-1', text })
    expect(response.statusCode).toBe(400)
    expect(publish).not.toHaveBeenCalled()
  })

  it('accepts emoji and Polish diacritics', async () => {
    const response = await post({ id: 't-1', text: 'Zażółć gęślą jaźń \u{1F4E6}\u{1F600}' })
    expect(response.statusCode).toBe(202)
    expect(publish).toHaveBeenCalledTimes(1)
  })

  it('accepts boundary lengths (id 100, text 5000)', async () => {
    const response = await post({ id: 'a'.repeat(100), text: 'x'.repeat(5000) })
    expect(response.statusCode).toBe(202)
    expect(publish).toHaveBeenCalledTimes(1)
  })

  it('does not echo the customer text in a validation error', async () => {
    const secret = 'my card is 4111 1111 1111 1111'
    const response = await post({ id: 'bad id', text: secret })
    expect(response.statusCode).toBe(400)
    expect(response.body).not.toContain(secret)
  })

  it('answers 503 when the queue is unavailable', async () => {
    publish.mockRejectedValue(new Error('broker down: customer text here'))
    const response = await post({ id: 't-1', text: 'Where is my order?' })

    expect(response.statusCode).toBe(503)
    expect(response.json()).toEqual({ error: 'queue unavailable' })
  })
})

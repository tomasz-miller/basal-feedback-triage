import { afterEach, describe, expect, it, vi } from 'vitest'
import { LmStudioError, LmStudioTransport } from '../../src/basal/transport/lmstudio.js'

const MESSAGES = [{ role: 'user' as const, content: 'x' }]
const OK_BODY = {
  choices: [{ logprobs: { content: [{ top_logprobs: [{ token: 'a', logprob: -0.1 }] }] } }],
  usage: { prompt_tokens: 10 },
}

interface Stub {
  modelFetches: () => number
  completionBodies: () => { model: string }[]
}

/** Stubs fetch: models come from a queue of ids, completions from a queue of [status, body]. */
function stubLmStudio(modelIds: string[], completions: [number, unknown][]): Stub {
  const models = [...modelIds]
  const queue = [...completions]
  const bodies: { model: string }[] = []
  const fetchMock = vi.fn((u: string, init?: RequestInit) => {
    if (u.endsWith('/api/v0/models')) {
      const id = models.shift() ?? 'basal-2.0-a'
      return Promise.resolve(Response.json({ data: [{ id, type: 'llm', state: 'loaded' }] }))
    }
    if (u.endsWith('/v1/chat/completions')) {
      bodies.push(JSON.parse(init?.body as string) as { model: string })
      const [status, body] = queue.shift() ?? [200, OK_BODY]
      return Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }))
    }
    throw new Error(`unexpected url ${u}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return {
    modelFetches: () => fetchMock.mock.calls.filter(([u]) => u.endsWith('/api/v0/models')).length,
    completionBodies: () => bodies,
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('LmStudioTransport', () => {
  it('carries the HTTP status of a rejected completion', async () => {
    stubLmStudio(['basal-2.0-a'], [[400, 'bad request']])
    const t = new LmStudioTransport('http://lm')
    const err = await t.nextToken(MESSAGES).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(LmStudioError)
    expect(err).toMatchObject({ status: 400 })
  })

  it('re-resolves the model id after a failed completion', async () => {
    const stub = stubLmStudio(['basal-2.0-a', 'basal-2.0-b'], [[404, 'model not found'], [200, OK_BODY]])
    const t = new LmStudioTransport('http://lm')
    await expect(t.nextToken(MESSAGES)).rejects.toBeInstanceOf(LmStudioError)
    await expect(t.nextToken(MESSAGES)).resolves.toMatchObject({ source: 'live' })
    expect(stub.completionBodies().map((b) => b.model)).toEqual(['basal-2.0-a', 'basal-2.0-b'])
  })

  it('keeps the cached model id across successful completions', async () => {
    const stub = stubLmStudio(['basal-2.0-a'], [[200, OK_BODY], [200, OK_BODY]])
    const t = new LmStudioTransport('http://lm')
    await t.nextToken(MESSAGES)
    await t.nextToken(MESSAGES)
    expect(stub.modelFetches()).toBe(1)
  })

  it('has no status when LM Studio is unreachable', async () => {
    // The error comes from listModels: model() fails before the completion fetch is made.
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')))
    const t = new LmStudioTransport('http://lm')
    const err = await t.nextToken(MESSAGES).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(LmStudioError)
    expect((err as LmStudioError).status).toBeUndefined()
  })
})

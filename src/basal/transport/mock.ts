// copied from basal-demo@b3c7a26 src/transport/mock.ts
import { readFile } from 'node:fs/promises'
import type { CallOptions, ChatMessage, CompletionResult, TopLogprob, Transport } from '../types.js'
import { promptKey } from './hash.js'

export interface RecordedCall {
  top: TopLogprob[]
  promptTokens: number
  latencyMs: number
}

/** One recordings pack: real LM Studio responses keyed by the exact prompt. */
export interface Recordings {
  schema: 2
  /** Model profile the responses were recorded with (src/basal/profiles.ts). */
  profile: string
  model: string
  recordedAt: string | null
  /** LM Studio version, when it was known at recording time. */
  lmStudioVersion?: string
  entries: Record<string, RecordedCall>
}

export class NotRecordedError extends Error {
  constructor() {
    super('This exact prompt has no recording. Switch to Live mode (LM Studio) to run custom inputs.')
  }
}

/**
 * Loader for MockTransport that reads one recordings pack (a `Recordings` object) from a JSON file. A missing file
 * means no recordings, so every prompt then fails with NotRecordedError. Malformed or wrongly shaped content throws
 * a plain Error naming the path (not a TypeError, which callers may treat as a transient network failure).
 */
export function loadRecordingsFile(path: string): () => Promise<Recordings[]> {
  return async () => {
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (err) {
      throw new Error(`Recordings file ${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      })
    }
    if (!isRecordings(parsed)) {
      throw new Error(`Recordings file ${path} is not a recordings pack (expected an object with schema 2 and an entries object)`)
    }
    return [parsed]
  }
}

/**
 * Throws when the packs hold no recording at all (a missing file loads as no packs, an empty one as no entries):
 * every prompt would then fail with NotRecordedError. For a service in mock mode this is a deployment error.
 */
export function assertHasRecordings(packs: Recordings[], path: string): void {
  const count = packs.reduce((sum, pack) => sum + Object.keys(pack.entries).length, 0)
  if (count === 0) throw new Error(`Recordings file ${path} is missing or has no entries; mock mode cannot classify anything`)
}

function isRecordings(value: unknown): value is Recordings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const { schema, entries } = value as { schema?: unknown; entries?: unknown }
  return schema === 2 && typeof entries === 'object' && entries !== null && !Array.isArray(entries)
}

function abortable(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted()
    const id = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(id)
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the abort reason (AbortError/TimeoutError) is forwarded unchanged; callers classify it by name
        reject(signal.reason)
      },
      { once: true },
    )
  })
}

/** Replays real LM Studio responses from recordings packs. */
export class MockTransport implements Transport {
  readonly kind = 'mock' as const

  private data: Promise<{ model: string; entries: Map<string, RecordedCall> }> | null = null

  constructor(
    private readonly loader: () => Promise<Recordings[]>,
    /** Replay delay unless a call asks otherwise: capped at this many ms. */
    private readonly maxDelayMs = 120,
  ) {}

  private load() {
    this.data ??= this.loader().then((packs) => {
      const entries = new Map<string, RecordedCall>()
      for (const p of packs) for (const [k, v] of Object.entries(p.entries)) entries.set(k, v)
      return { model: packs[0]?.model ?? 'basal-2.0-4.5b-mlx', entries }
    })
    this.data.catch(() => (this.data = null)) // a failed load is retried on the next call
    return this.data
  }

  async model() {
    return (await this.load()).model
  }

  /** Is this exact prompt recorded? */
  async has(messages: ChatMessage[]) {
    return (await this.load()).entries.has(promptKey(messages))
  }

  async nextToken(messages: ChatMessage[], opts: CallOptions = {}): Promise<CompletionResult> {
    const hit = (await this.load()).entries.get(promptKey(messages))
    if (!hit) throw new NotRecordedError()
    const delay = opts.mockDelay === 'truthful' ? hit.latencyMs : Math.min(hit.latencyMs, opts.mockDelay ?? this.maxDelayMs)
    await abortable(delay, opts.signal)
    return { top: hit.top, promptTokens: hit.promptTokens, source: 'mock', latencyMs: hit.latencyMs }
  }
}

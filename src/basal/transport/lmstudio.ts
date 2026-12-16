// adapted from basal-demo@b3c7a26 src/transport/lmstudio.ts (adds LmStudioError.status and re-resolves the model after a failed completion)
import { DEFAULT_PROFILE } from '../profiles.js'
import type { CallOptions, ChatMessage, CompletionResult, TopLogprob, Transport } from '../types.js'

interface ModelEntry {
  id: string
  type?: string
  state?: string
}

export class LmStudioError extends Error {
  constructor(
    message: string,
    /** HTTP status of a non-2xx completion; undefined for every other failure. */
    readonly status?: number,
  ) {
    super(message)
  }
}

/** The parts of the /v1/chat/completions response that are read (Response.json() is `unknown` under Node's types). */
interface CompletionBody {
  error?: unknown
  choices?: { logprobs?: { content?: { top_logprobs?: TopLogprob[] }[] } }[]
  usage?: { prompt_tokens?: number }
}

export interface LmStudioOptions {
  /** Model id to use instead of picking the loaded basal-2.0 model. */
  model?: string
  /** LM Studio's MLX engine returns at most 10 (its API refuses more than 20). */
  topLogprobs?: number
  /** The MLX engine returns no logprobs with max_tokens 1 after an assistant prefill; the first token is read. */
  maxTokens?: number
}

/**
 * LM Studio's OpenAI-compatible server. /v1/chat/completions is the endpoint that returns top_logprobs, and it
 * continues a trailing assistant message, which gives basal's `{"answer": "` prefill.
 */
export class LmStudioTransport implements Transport {
  readonly kind = 'live' as const
  private modelId: Promise<string> | null = null
  private readonly topLogprobs: number
  private readonly maxTokens: number

  constructor(
    private readonly baseUrl: string,
    private readonly opts: LmStudioOptions = {},
  ) {
    this.topLogprobs = opts.topLogprobs ?? DEFAULT_PROFILE.topLogprobs
    this.maxTokens = opts.maxTokens ?? DEFAULT_PROFILE.maxTokens
  }

  async listModels(signal?: AbortSignal): Promise<ModelEntry[]> {
    // /api/v0/models also reports type and load state; fall back to the OpenAI listing.
    for (const path of ['/api/v0/models', '/v1/models']) {
      try {
        const res = await fetch(this.baseUrl + path, { signal })
        if (!res.ok) continue
        const body = (await res.json()) as { data?: ModelEntry[] }
        if (body.data) return body.data
      } catch (e) {
        if (signal?.aborted) throw e
      }
    }
    throw new LmStudioError(`LM Studio server not reachable at ${this.baseUrl}`)
  }

  model(): Promise<string> {
    this.modelId ??= this.listModels().then((models) => {
      if (this.opts.model) return this.opts.model
      const llms = models.filter((m) => !m.type || m.type === 'llm' || m.type === 'vlm')
      const basal = llms.filter((m) => /basal-2/i.test(m.id))
      const pick = basal.find((m) => m.state === 'loaded') ?? basal[0]
      if (!pick) throw new LmStudioError('No basal-2.0 model in LM Studio — load basal-2.0-4.5B-MLX-8bit')
      return pick.id
    })
    this.modelId.catch(() => (this.modelId = null))
    return this.modelId
  }

  /** Asks LM Studio again (model() keeps its answer until a completion fails): for a connection check after LM Studio restarted. */
  refresh(): Promise<string> {
    this.modelId = null
    return this.model()
  }

  async nextToken(messages: ChatMessage[], opts: CallOptions = {}): Promise<CompletionResult> {
    const t = performance.now()
    const res = await fetch(`${this.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: opts.signal,
      body: JSON.stringify({
        model: await this.model(),
        messages,
        max_tokens: this.maxTokens,
        temperature: 0,
        logprobs: true,
        top_logprobs: this.topLogprobs,
        stream: false,
      }),
    })
    if (!res.ok) {
      // LM Studio may have changed its model, so the id is looked up again on the next call.
      this.modelId = null
      throw new LmStudioError(`LM Studio ${res.status}: ${await res.text()}`, res.status)
    }
    const body = (await res.json()) as CompletionBody
    if (body?.error) throw new LmStudioError(`LM Studio: ${typeof body.error === 'string' ? body.error : JSON.stringify(body.error)}`)
    const top = body?.choices?.[0]?.logprobs?.content?.[0]?.top_logprobs
    if (!top?.length) throw new LmStudioError('LM Studio returned no logprobs for the first token (is the model basal-2.0 on the MLX engine?)')
    return {
      top: top.map(({ token, logprob }) => ({ token, logprob })),
      promptTokens: body.usage?.prompt_tokens ?? 0,
      source: 'live',
      latencyMs: performance.now() - t,
    }
  }
}

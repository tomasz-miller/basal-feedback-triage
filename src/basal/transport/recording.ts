// copied from basal-demo@b3c7a26 src/transport/recording.ts
import type { CallOptions, ChatMessage, CompletionResult, Transport } from '../types.js'
import { promptKey } from './hash.js'
import type { RecordedCall } from './mock.js'

/** Wraps a live transport and keeps every response, keyed like MockTransport looks them up. */
export class RecordingTransport implements Transport {
  readonly kind = 'live' as const
  readonly entries: Record<string, RecordedCall> = {}

  constructor(private readonly inner: Transport) {}

  model() {
    return this.inner.model()
  }

  async nextToken(messages: ChatMessage[], opts?: CallOptions): Promise<CompletionResult> {
    const t = performance.now()
    const res = await this.inner.nextToken(messages, opts)
    this.entries[promptKey(messages)] = {
      top: res.top,
      promptTokens: res.promptTokens,
      latencyMs: Math.round(res.latencyMs ?? performance.now() - t),
    }
    return res
  }
}

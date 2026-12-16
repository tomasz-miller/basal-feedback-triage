// copied from basal-demo@b3c7a26 src/basal/engine.ts
// decide(): the basal-serve /v1/systemone pipeline (engine v2.0.0), run against a Transport (LM Studio or recordings).
import { certifiedThreshold, temperatureOf } from './calibration.js'
import { inject } from './facts.js'
import { profileFor, type ModelProfile } from './profiles.js'
import { orderPerms, renderMessages, textOf } from './prompt.js'
import { answerFor, multiAnswer, toItems, type Item } from './questions.js'
import { applyTemperature, averageOrders, codeLogprobs, softmax } from './readout.js'
import type {
  Answer,
  BranchTrace,
  CallOptions,
  ChatMessage,
  DecisionRequest,
  DecisionResult,
  OrderTrace,
  QuestionTrace,
  Transport,
} from './types.js'

export interface DecideOptions extends Omit<CallOptions, 'signal'> {
  /** Called after every model call: (calls done, calls total). */
  onProgress?: (done: number, total: number) => void
  signal?: AbortSignal
  /** Model profile; by default looked up from the transport's model id. */
  profile?: ModelProfile
  /** Option orders per question (default: the profile's). Thresholds hold only for the calibration file's orders. */
  orders?: 1 | 2
}

/** Thrown for a question the runtime can't read exactly (more options than it returns top logprobs). */
export class NeedsBackendError extends Error {}

/** The state text the prompts use: the request's state, with the computed facts block when facts are on. */
export function stateTextOf(req: DecisionRequest): string {
  if (req.facts != null && req.facts !== 'off' && req.facts !== 'auto') throw new Error('facts must be "off" or "auto"')
  const text = textOf(req.state)
  return req.facts === 'auto' ? inject(text) : text
}

export interface PlannedPrompt {
  question: string
  /** Label key of a multi branch. */
  label: string | null
  perm: number[]
  messages: ChatMessage[]
}

/**
 * Every prompt a request sends, in call order, without calling the model (fixture coverage, call counts). It renders
 * any valid request; whether this runtime can answer it is checked by servable().
 */
export function plannedPrompts(req: DecisionRequest, orders: 1 | 2 = 1): PlannedPrompt[] {
  const state = stateTextOf(req)
  const items = toItems(state, req.questions, { lang: req.lang })
  return items.flatMap((it) =>
    it.branches.flatMap((b, bi) =>
      orderPerms(b.options.length, orders).map((perm) => ({
        question: it.name,
        label: it.type === 'multi' ? it.keys[bi]! : null,
        perm,
        messages: renderMessages(state, b.question, perm.map((j) => b.options[j]!), it.lang),
      })),
    ),
  )
}

/** The request's items, refusing what this runtime can't answer exactly (before any model call). */
function servable(req: DecisionRequest, state: string, profile: ModelProfile): Item[] {
  const items = toItems(state, req.questions, { lang: req.lang })
  for (const it of items) {
    if (it.multi && it.multi.objective !== 'threshold')
      throw new NeedsBackendError(`question '${it.name}': objective "${it.multi.objective}" needs basal-serve (this demo serves "threshold")`)
    for (const b of it.branches)
      if (b.options.length > profile.topLogprobs)
        throw new NeedsBackendError(
          `question '${it.name}': ${b.options.length} options, but ${profile.label} returns only the top ` +
            `${profile.topLogprobs} logprobs — more options need basal-serve`,
        )
  }
  return items
}

/** Number of model calls a request needs; throws for a request this runtime can't answer. */
export function countCalls(req: DecisionRequest, profile: ModelProfile, orders: 1 | 2 = profile.orders): number {
  const items = servable(req, stateTextOf(req), profile)
  return items.reduce((n, it) => n + it.branches.length * orders, 0)
}

export async function decide(req: DecisionRequest, transport: Transport, opts: DecideOptions = {}): Promise<DecisionResult> {
  const t0 = performance.now()
  const model = await transport.model()
  const profile = opts.profile ?? profileFor(model)
  const orders = opts.orders ?? profile.orders
  const cal = profile.calibration
  const state = stateTextOf(req)
  const items = servable(req, state, profile)
  const total = items.reduce((n, it) => n + it.branches.length * orders, 0)
  const call: CallOptions = { signal: opts.signal, priority: opts.priority, timeoutMs: opts.timeoutMs, mockDelay: opts.mockDelay }
  let done = 0
  let inputTokens = 0

  const runBranch = async (item: Item, question: string, options: string[]): Promise<BranchTrace> => {
    const perms = orderPerms(options.length, orders)
    const traces: OrderTrace[] = []
    // LM Studio serves one request at a time, so the orders run one after another.
    for (const perm of perms) {
      opts.signal?.throwIfAborted()
      const messages = renderMessages(state, question, perm.map((j) => options[j]!), item.lang)
      const t = performance.now()
      const res = await transport.nextToken(messages, call)
      inputTokens += res.promptTokens
      const { logprobs, missing, floor } = codeLogprobs(res.top, options.length)
      traces.push({
        perm,
        messages,
        top: res.top,
        letterProbs: softmax(logprobs),
        missing,
        floor,
        latencyMs: res.latencyMs ?? performance.now() - t,
        source: res.source,
      })
      opts.onProgress?.(++done, total)
    }
    const averaged = averageOrders(perms, traces.map((o) => o.letterProbs))
    const temperature = item.uncalibrated ? 1 : temperatureOf(cal, item.prim, options.length)
    return {
      question,
      options,
      lang: item.lang,
      orders: traces,
      averaged,
      temperature,
      calibrated: applyTemperature(averaged, temperature),
      complete: traces.every((o) => !o.missing.length),
    }
  }

  const answers: Record<string, Answer> = {}
  const traces: Record<string, QuestionTrace> = {}
  for (const item of items) {
    const tq = performance.now()
    const branches: BranchTrace[] = []
    for (const b of item.branches) branches.push(await runBranch(item, b.question, b.options))
    answers[item.name] =
      item.type === 'multi'
        ? multiAnswer(item, branches.map((b) => b.calibrated[0]!))
        : answerFor(item, branches[0]!.calibrated, cal, orders)
    traces[item.name] = {
      name: item.name,
      type: item.type,
      prim: item.prim,
      keys: item.keys,
      branches,
      latencyMs: performance.now() - tq,
      certified5: item.uncalibrated ? null : certifiedThreshold(cal, item.prim, 0.05, orders),
    }
  }

  const sources = new Set(
    Object.values(traces).flatMap((t) => t.branches.flatMap((b) => b.orders.map((o) => o.source ?? transport.kind))),
  )
  return {
    request: req,
    response: {
      model,
      answers,
      usage: {
        input_tokens: inputTokens,
        output_tokens: 0,
        questions: items.length,
        branches: items.reduce((n, it) => n + it.branches.length, 0),
        latency_ms: Math.round(performance.now() - t0),
      },
    },
    traces,
    profile: profile.id,
    orders,
    stateText: state,
    source: sources.size <= 1 ? ([...sources][0] ?? transport.kind) : sources.has('fallback') ? 'fallback' : 'mixed',
  }
}

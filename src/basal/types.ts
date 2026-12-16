// copied from basal-demo@b3c7a26 src/basal/types.ts
// Request / response types mirroring the basal-serve HTTP API (POST /v1/systemone), engine v2.0.0.

export type QuestionType = 'choice' | 'noul' | 'score' | 'multi' | 'act'
export type OptionKeys = 'show' | 'hide'
export type Lang = 'pl' | 'en'

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

/** {key: description} (a description may be any JSON value or null) or a list of keys / score levels. */
export type Criteria = Record<string, JsonValue> | string[]

/** Cost matrix C[action][outcome], or the short form {wrong: W, defer: D}. */
export type Costs = Record<string, Record<string, number>> | { wrong: number; defer?: number }

export interface Question {
  type?: QuestionType
  instructions?: JsonValue
  criteria?: Criteria
  /** score: the levels, lowest first (alias of criteria). */
  levels?: Criteria
  option_keys?: OptionKeys
  // multi
  objective?: 'threshold' | 'exact' | 'iou' | 'f1'
  threshold?: number
  min?: number
  max?: number
  exclusive?: string[]
  fallback?: string
  fallback_threshold?: number
  // act
  costs?: Costs
  max_error?: number
  defer_action?: string
  base?: 'choice' | 'noul'
}

export interface DecisionRequest {
  state: JsonValue
  questions: Record<string, Question>
  /** Prompt language for every question, instead of the one detected from its text. */
  lang?: Lang
  /** "auto": append calendar / VAT facts computed from a Polish state (see facts.ts). */
  facts?: 'off' | 'auto'
}

interface BaseAnswer {
  probabilities: Record<string, number>
}

export interface ChoiceAnswer extends BaseAnswer {
  type: 'choice'
  choice: string
  confidence: number
}

export interface NoulAnswer extends BaseAnswer {
  type: 'noul'
  noul: number
  confidence: number
}

export interface ScoreAnswer extends BaseAnswer {
  type: 'score'
  score: number
  legend: Record<string, string>
  confidence: number
}

export interface MultiAnswer extends BaseAnswer {
  type: 'multi'
  selected: string[]
  threshold: number
  set_confidence: number
  constraints_applied?: {
    exclusive: string[]
    fallback: string | null
    chosen: 'labels' | 'exclusive' | 'fallback' | 'empty'
    fallback_threshold?: number
    fallback_threshold_source?: 'request' | 'calibration' | 'default'
  }
}

export interface ActAnswer extends BaseAnswer {
  type: 'act'
  action: string
  expected_costs: Record<string, number>
  answer: string
  confidence: number
  calibration: 'validated' | 'unvalidated'
  /** With max_error: the decision goes to a person. */
  deferred?: boolean
  /** The automatic action that max_error turned down. */
  refused?: string
  /** Set when the question type has no certified threshold for this max_error. */
  max_error?: string
}

export type Answer = ChoiceAnswer | NoulAnswer | ScoreAnswer | MultiAnswer | ActAnswer

export interface DecisionResponse {
  model: string
  answers: Record<string, Answer>
  usage: {
    input_tokens: number
    output_tokens: 0
    questions: number
    branches: number
    latency_ms: number
  }
}

// ---- Transport + trace (demo-specific: what happened under the hood) ----

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface TopLogprob {
  token: string
  logprob: number
}

export interface CallOptions {
  signal?: AbortSignal
  /** Higher runs first when calls queue up (game > chapter > toy). */
  priority?: number
  /** Live calls slower than this fall back to a recording when one exists. */
  timeoutMs?: number
  /** Mock replay delay: the recorded latency ('truthful') or capped at N ms. */
  mockDelay?: 'truthful' | number
}

export interface CompletionResult {
  top: TopLogprob[]
  promptTokens: number
  /** Where the answer came from: LM Studio, a recording, or a recording after a slow live call. */
  source?: 'live' | 'mock' | 'fallback'
  latencyMs?: number
}

export interface Transport {
  readonly kind: 'live' | 'mock'
  model(): Promise<string>
  /** Top next-token logprobs after the given messages (last message = assistant prefill). */
  nextToken(messages: ChatMessage[], opts?: CallOptions): Promise<CompletionResult>
}

/** One option order of one branch: the prompt sent and what came back. */
export interface OrderTrace {
  perm: number[]
  messages: ChatMessage[]
  top: TopLogprob[]
  /** Softmax over the option codes, by position in this order. */
  letterProbs: number[]
  /** Codes (by position) that were not among the returned top logprobs. */
  missing: number[]
  /** Logprob given to the missing codes: the smallest one returned (an upper bound on theirs). */
  floor: number | null
  latencyMs: number
  source?: CompletionResult['source']
}

export interface BranchTrace {
  question: string
  options: string[]
  lang: Lang
  orders: OrderTrace[]
  /** Average of the orders, in canonical option order (before temperature). */
  averaged: number[]
  temperature: number
  /** After temperature. */
  calibrated: number[]
  /** Every option code was among the returned top logprobs, in every order. */
  complete: boolean
}

export interface QuestionTrace {
  name: string
  type: QuestionType
  /** Question type whose temperature and certificate apply. */
  prim: 'choice' | 'noul' | 'score'
  keys: string[]
  branches: BranchTrace[]
  latencyMs: number
  /** Confidence threshold certified at 5% error for this question type, if any (null: none on this model). */
  certified5: number | null
}

export interface DecisionResult {
  request: DecisionRequest
  response: DecisionResponse
  traces: Record<string, QuestionTrace>
  /** Profile id and option orders the decision was read with. */
  profile: string
  orders: 1 | 2
  /** The state text the prompts used (with the facts block when facts were on). */
  stateText: string
  /** Where the answers came from; 'fallback' when any call was answered from a recording after a slow live call. */
  source: 'live' | 'mock' | 'fallback' | 'mixed'
}

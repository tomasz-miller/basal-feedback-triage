import { UnsupportedModelError } from '../basal/profiles.js'
import { LmStudioError } from '../basal/transport/lmstudio.js'
import type { Classification } from '../decision/classify.js'
import type { Db, StoredClassification, UnavailableReason } from '../db.js'
import { cleanString, describeError, errorName, MAX_RAW_CHARS, normalizeReceivedAt } from '../messages.js'

export type Outcome = 'classified' | 'replayed' | 'unavailable' | 'dlq'

export interface HandleDeps {
  classify: (text: string, signal: AbortSignal) => Promise<Classification>
  db: Pick<Db, 'saveClassification' | 'findClassification'>
  publish: (topic: string, key: string, value: unknown) => Promise<void>
  /** Waits between attempts. May reject (the service aborts the wait on shutdown); that propagates to the caller. */
  sleep: (ms: number) => Promise<void>
  now: () => number
  /** How long a ticket may wait for Basal, counted from its receivedAt. */
  maxWaitMs: number
  /** Time limit of one Basal call. */
  callTimeoutMs: number
  /** Structured log sink. Events never contain the ticket text. */
  log?: (event: Record<string, unknown>) => void
}

/** Pauses between attempts: 1, 2, 4, 8, 16 s, then 30 s for as long as Basal stays down. */
const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000] as const

/** Consecutive rejections (400 or 413) after which LM Studio is taken to refuse this very ticket. */
const MAX_REJECTIONS = 3

const NETWORK_CODE = /^(E[A-Z]+|UND_ERR_\w+)$/

/**
 * Is this failure of the Basal call about Basal's availability (retry later) rather than about the ticket (DLQ)?
 * Transient: LM Studio errors, network failures of fetch, and the call timeout.
 * Everything else, including a missing recording or an unsupported model, would fail again on every retry.
 * Client rejections (see isRejectedRequest) are LM Studio errors too, but handleReceived treats them separately.
 */
export function isTransient(err: unknown): boolean {
  if (err instanceof LmStudioError) return true
  if (typeof err !== 'object' || err === null) return false
  const name = (err as { name?: unknown }).name
  if (name === 'TimeoutError' || name === 'AbortError') return true
  if (err instanceof TypeError) {
    if (err.message === 'fetch failed') return true
    const code = (err.cause as { code?: unknown } | null | undefined)?.code
    return typeof code === 'string' && NETWORK_CODE.test(code)
  }
  return false
}

/**
 * LM Studio answered 400 or 413: it refuses the content of this request. Other 4xx (401, 403, 404, 422, ...) are about
 * the service's setup, not the ticket, so they stay transient and the tickets wait in Kafka.
 */
export function isRejectedRequest(err: unknown): boolean {
  return err instanceof LmStudioError && (err.status === 400 || err.status === 413)
}

interface Ticket {
  id: string
  text: string
  /** Normalized ISO 8601, which Postgres always accepts as timestamptz. */
  receivedAt: string
}

type Parsed = { ok: true; ticket: Ticket } | { ok: false; id?: string; reason: string; error: string }

function parse(raw: string): Parsed {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    // The parser's own message quotes the payload, so only the fixed text goes into the error.
    return { ok: false, reason: 'invalid_json', error: 'SyntaxError: message is not valid JSON' }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: 'invalid_message', error: 'message is not a JSON object' }
  }
  const { id, text, receivedAt } = value as Record<string, unknown>
  if (!cleanString(id)) return { ok: false, reason: 'invalid_message', error: 'missing or invalid id' }
  if (!cleanString(text)) return { ok: false, id, reason: 'invalid_message', error: 'missing or invalid text' }
  const received = normalizeReceivedAt(receivedAt)
  if (received === null) return { ok: false, id, reason: 'invalid_message', error: 'missing or invalid receivedAt' }
  return { ok: true, ticket: { id, text, receivedAt: received } }
}

/**
 * The stored record is the truth: a different text under the same id is a conflict (a client bug or an overwrite
 * attempt) and must not put a mismatching text/classification pair on the topic; the same text is published again
 * from the record.
 */
async function replay(id: string, text: string, stored: StoredClassification, deps: HandleDeps): Promise<Outcome> {
  if (stored.text !== text) {
    await deps.publish('feedback.dlq', id, {
      id,
      reason: 'id_conflict',
      error: 'a ticket with this id was already processed with a different text',
    })
    deps.log?.({ id, outcome: 'dlq', reason: 'id_conflict', attempts: 0 })
    return 'dlq'
  }
  await deps.publish('feedback.classified', id, {
    id,
    text: stored.text,
    receivedAt: stored.receivedAt,
    classification: stored.classification,
    reason: stored.reason,
  })
  deps.log?.({ id, outcome: 'replayed', attempts: 0 })
  return 'replayed'
}

/**
 * The insert wrote nothing: another consumer saved this id after our lookup (the first write wins). Our own
 * classification is dropped and the stored record is handled like any redelivery.
 */
async function replayAfterLostInsert(id: string, text: string, deps: HandleDeps): Promise<Outcome> {
  const stored = await deps.db.findClassification(id)
  if (stored === null) throw new Error(`feedback row for id ${id} was not inserted and cannot be read back`)
  return replay(id, text, stored, deps)
}

/**
 * Handles one feedback.received message: classify it (waiting for Basal if it is down), store the result and
 * publish feedback.classified. A returned outcome means the message is fully handled and may be committed.
 * A thrown error is an infrastructure failure (database, broker, aborted wait): the message must not be committed.
 *
 * Redelivery is safe at every point: the stored record is looked up first, and a ticket that was saved but not yet
 * published is published again from the record. Once the result is saved Basal is not called again for the id; a stop
 * during a Basal call, before the save, costs one more call on redelivery.
 */
export async function handleReceived(raw: string, deps: HandleDeps): Promise<Outcome> {
  const parsed = parse(raw)
  if (!parsed.ok) {
    await deps.publish('feedback.dlq', parsed.id ?? '', {
      ...(parsed.id === undefined ? {} : { id: parsed.id }),
      raw: raw.slice(0, MAX_RAW_CHARS),
      reason: parsed.reason,
      error: parsed.error,
    })
    deps.log?.({ id: parsed.id ?? null, outcome: 'dlq', reason: parsed.reason, attempts: 0 })
    return 'dlq'
  }
  const { id, text, receivedAt } = parsed.ticket
  const receivedMs = Date.parse(receivedAt)

  // The id was handled before (a redelivery or a repeated POST): follow the stored record.
  const stored = await deps.db.findClassification(id)
  if (stored !== null) return replay(id, text, stored, deps)

  const backOff = async (attempt: number, err: unknown): Promise<void> => {
    const waitMs = BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)]!
    deps.log?.({ id, event: 'retry', attempt, waitMs, errorName: errorName(err) })
    await deps.sleep(waitMs)
  }
  const toDlq = async (err: unknown, attempt: number): Promise<Outcome> => {
    await deps.publish('feedback.dlq', id, {
      id,
      text,
      receivedAt,
      reason: 'classification_failed',
      error: describeError(err),
    })
    deps.log?.({ id, outcome: 'dlq', reason: 'classification_failed', errorName: errorName(err), attempts: attempt })
    return 'dlq'
  }
  let rejections = 0
  for (let attempt = 1; ; attempt++) {
    let classification: Classification
    try {
      classification = await deps.classify(text, AbortSignal.timeout(deps.callTimeoutMs))
    } catch (err) {
      // Not about the ticket: the wrong basal model is loaded in LM Studio. Fatal for the service (the caller logs
      // it, does not commit and exits), so that the tickets wait in Kafka for the operator instead of landing in the DLQ.
      if (err instanceof UnsupportedModelError) throw err
      // A single 400/413 may be a stale model id (the transport re-resolves it on the next call), so only consecutive
      // rejections mean that LM Studio refuses this ticket. They go to the DLQ regardless of the ticket's age.
      if (isRejectedRequest(err)) {
        rejections++
        if (rejections === MAX_REJECTIONS) return toDlq(err, attempt)
        await backOff(attempt, err)
        continue
      }
      rejections = 0
      if (!isTransient(err)) return toDlq(err, attempt)
      // The age is checked only after a failure, so a backlog that built up during an outage is classified
      // normally as soon as Basal answers.
      if (deps.now() - receivedMs >= deps.maxWaitMs) {
        const reason: UnavailableReason = 'basal_unavailable'
        if (!(await deps.db.saveClassification(id, text, receivedAt, null, reason))) return replayAfterLostInsert(id, text, deps)
        await deps.publish('feedback.classified', id, { id, text, receivedAt, classification: null, reason })
        deps.log?.({ id, outcome: 'unavailable', errorName: errorName(err), attempts: attempt })
        return 'unavailable'
      }
      await backOff(attempt, err)
      continue
    }
    if (!(await deps.db.saveClassification(id, text, receivedAt, classification, null))) return replayAfterLostInsert(id, text, deps)
    await deps.publish('feedback.classified', id, { id, text, receivedAt, classification, reason: null })
    deps.log?.({ id, outcome: 'classified', attempts: attempt, latencyMs: classification.latencyMs })
    return 'classified'
  }
}

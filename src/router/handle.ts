import type { Classification } from '../decision/classify.js'
import { CATEGORIES, FRUSTRATIONS } from '../decision/questions.js'
import { route } from '../decision/route.js'
import type { Db } from '../db.js'
import { cleanString, MAX_RAW_CHARS } from '../messages.js'

export type Outcome = 'routed' | 'unchanged' | 'dlq'

export interface HandleDeps {
  db: Pick<Db, 'findRouting' | 'saveRouting' | 'saveThreshold'>
  publish: (topic: string, key: string, value: unknown) => Promise<void>
  /** Minimum category confidence for an automatic route. */
  threshold: number
  /** Structured log sink. Events never contain the ticket text. */
  log?: (event: Record<string, unknown>) => void
}

interface Event {
  id: string
  text: string
  receivedAt: string
  classification: Classification | null
  reason: 'basal_unavailable' | null
}

type Parsed = { ok: true; event: Event } | { ok: false; id?: string; reason: string; error: string }

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isProbability(value: unknown): value is number {
  return isNumber(value) && value >= 0 && value <= 1
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Checks the fields the router reads (route() and the output message). The rest of the classification is not used here.
function isClassification(value: unknown): value is Classification {
  if (!isRecord(value)) return false
  const { category, categoryConfidence, urgentProb, frustrationProbs, frustrationScore } = value
  return (
    typeof category === 'string' &&
    (CATEGORIES as readonly string[]).includes(category) &&
    isProbability(categoryConfidence) &&
    isProbability(urgentProb) &&
    isRecord(frustrationProbs) &&
    FRUSTRATIONS.every((level) => isProbability(frustrationProbs[level])) &&
    isNumber(frustrationScore)
  )
}

function parse(raw: string): Parsed {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    // The parser's own message quotes the payload, so only the fixed text goes into the error.
    return { ok: false, reason: 'invalid_json', error: 'SyntaxError: message is not valid JSON' }
  }
  if (!isRecord(value)) return { ok: false, reason: 'invalid_message', error: 'message is not a JSON object' }
  const { id, text, receivedAt, classification, reason } = value
  if (!cleanString(id)) return { ok: false, reason: 'invalid_message', error: 'missing or invalid id' }
  if (!cleanString(text)) return { ok: false, id, reason: 'invalid_message', error: 'missing or invalid text' }
  if (typeof receivedAt !== 'string' || Number.isNaN(Date.parse(receivedAt))) {
    return { ok: false, id, reason: 'invalid_message', error: 'missing or invalid receivedAt' }
  }
  // The classifier emits exactly two shapes: a classification with no reason, or no classification with the reason.
  if (classification === null) {
    if (reason !== 'basal_unavailable') {
      return { ok: false, id, reason: 'invalid_message', error: 'no classification requires reason basal_unavailable' }
    }
    return { ok: true, event: { id, text, receivedAt, classification: null, reason } }
  }
  if (!isClassification(classification)) {
    return { ok: false, id, reason: 'invalid_message', error: 'missing or invalid classification' }
  }
  if (reason !== null) return { ok: false, id, reason: 'invalid_message', error: 'a classification requires reason null' }
  return { ok: true, event: { id, text, receivedAt, classification, reason: null } }
}

/**
 * Handles one feedback.classified message: computes the route and priority, publishes the ticket to the target topic
 * and records the routing on the row. A returned outcome means the message is fully handled and may be committed.
 * A thrown error is an infrastructure failure (database, broker): the message must not be committed.
 *
 * Delivery is at least once, never lossy. The stored routing is read first. If route and priority are unchanged the
 * ticket already sits on the right topic with the right priority, so nothing is published; only a differing
 * threshold is brought up to date. Otherwise the target topic is published FIRST and the row is updated SECOND, so a
 * crash in between redelivers the message and publishes it again (a duplicate downstream) instead of recording a
 * routing that no team ever received.
 *
 * Replaying feedback.classified under a new consumer group with another THRESHOLD overwrites the routes of tickets
 * that were already published: a ticket whose route changed is published to its new topic, and the message on the
 * old topic stays there.
 */
export async function handleClassified(raw: string, deps: HandleDeps): Promise<Outcome> {
  const parsed = parse(raw)
  if (!parsed.ok) {
    await deps.publish('feedback.dlq', parsed.id ?? '', {
      ...(parsed.id === undefined ? {} : { id: parsed.id }),
      raw: raw.slice(0, MAX_RAW_CHARS),
      reason: parsed.reason,
      error: parsed.error,
    })
    deps.log?.({ id: parsed.id ?? null, outcome: 'dlq', reason: parsed.reason })
    return 'dlq'
  }
  const { id, text, receivedAt, classification, reason } = parsed.event

  const stored = await deps.db.findRouting(id)
  if (stored === null) {
    // The classifier writes the row before it publishes, so this should not happen.
    await deps.publish('feedback.dlq', id, {
      id,
      reason: 'unknown_id',
      error: 'no stored ticket for this id; the classifier writes the row before it publishes',
    })
    deps.log?.({ id, outcome: 'dlq', reason: 'unknown_id' })
    return 'dlq'
  }

  const routing = route(classification, deps.threshold)
  if (stored.route === routing.route && stored.priority === routing.priority) {
    // The team already has this ticket on this topic with this priority: nothing to publish. Only the threshold the
    // routing was recomputed under is brought up to date (routed_at keeps the time of the last publish).
    if (stored.threshold !== deps.threshold) await deps.db.saveThreshold(id, deps.threshold)
    deps.log?.({ id, outcome: 'unchanged', route: routing.route, priority: routing.priority, threshold: deps.threshold })
    return 'unchanged'
  }

  await deps.publish(routing.route, id, {
    id,
    text,
    receivedAt,
    category: classification?.category ?? null,
    categoryConfidence: classification?.categoryConfidence ?? null,
    priority: routing.priority,
    frustrationScore: classification?.frustrationScore ?? null,
    reason,
  })
  await deps.db.saveRouting(id, routing, deps.threshold)
  deps.log?.({ id, outcome: 'routed', route: routing.route, priority: routing.priority, threshold: deps.threshold })
  return 'routed'
}

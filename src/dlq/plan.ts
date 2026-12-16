import { cleanString, normalizeReceivedAt } from '../messages.js'

export interface ReceivedMessage {
  id: string
  text: string
  receivedAt: string
}

export type SkipReason =
  | 'unreadable'
  | 'invalid_ticket'
  | 'unknown_reason'
  | 'invalid_json'
  | 'invalid_message'
  | 'id_conflict'
  | 'unknown_id'

export type ReprocessPlan =
  | { action: 'republish'; message: ReceivedMessage; errorName: string | null }
  | { action: 'skip'; id: string | null; reason: SkipReason }

/** DLQ reasons that are reported as they are. Anything else on the topic is not trusted to be echoed. */
const KNOWN_REASONS: ReadonlySet<string> = new Set(['invalid_json', 'invalid_message', 'id_conflict', 'unknown_id'])

const ERROR_NAME = /^([A-Za-z][A-Za-z0-9_]{0,63}): /

/**
 * Decides what to do with one feedback.dlq message: only classification_failed carries a valid ticket and is sent
 * again. The result never contains the ticket text (except in the message to republish) or the error text.
 */
export function planReprocess(raw: string, now: () => number): ReprocessPlan {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return { action: 'skip', id: null, reason: 'unreadable' }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { action: 'skip', id: null, reason: 'unreadable' }
  }
  const { id, text, receivedAt, reason, error } = value as Record<string, unknown>
  const safeId = cleanString(id) ? id : null

  if (reason !== 'classification_failed') {
    const known = typeof reason === 'string' && KNOWN_REASONS.has(reason)
    return { action: 'skip', id: safeId, reason: known ? (reason as SkipReason) : 'unknown_reason' }
  }
  if (safeId === null || !cleanString(text)) return { action: 'skip', id: safeId, reason: 'invalid_ticket' }

  // Messages dead-lettered before receivedAt was added to them (or with a broken one) are stamped with the current time.
  const stamped = normalizeReceivedAt(receivedAt) ?? new Date(now()).toISOString()
  const errorName = typeof error === 'string' ? (ERROR_NAME.exec(error)?.[1] ?? null) : null
  return { action: 'republish', message: { id: safeId, text, receivedAt: stamped }, errorName }
}

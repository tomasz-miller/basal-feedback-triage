import { planReprocess, type SkipReason } from './plan.js'

export const REPROCESS_BATCH_SIZE = 50
export const IDLE_TIMEOUT_MS = 10_000

const PLAIN_ID = /^[A-Za-z0-9._-]+$/

/** Ids the API accepts print as they are; anything else (a hand-written DLQ message) is JSON-escaped so it cannot forge lines. */
export const printableId = (id: string): string => (PLAIN_ID.test(id) ? id : JSON.stringify(id))

/** Distinct names let the script log which failure happened without logging error.message. */
export class IdleTimeoutError extends Error {
  override name = 'IdleTimeoutError'
}
export class RangeEndedError extends Error {
  override name = 'RangeEndedError'
}

export interface DlqRecord {
  partition: number
  offset: bigint
  value: string
  commit(): Promise<void>
}

export interface ReprocessDeps {
  publish: (topic: string, key: string, value: unknown) => Promise<void>
  print: (line: string) => void
  now: () => number
  dryRun: boolean
  batchSize: number
  idleTimeoutMs: number
}

export interface ReprocessSummary {
  sent: number
  skipped: Partial<Record<SkipReason, number>>
}

/**
 * partition → end offset (exclusive) for partitions with unread messages; start = max(committed, earliest).
 * A committed offset below earliest (retention removed those messages) must not keep a partition pending forever.
 */
export function pendingPartitions(latest: bigint[], earliest: bigint[], committed: bigint[]): Map<number, bigint> {
  const pending = new Map<number, bigint>()
  latest.forEach((end, partition) => {
    const start = committed[partition]! >= earliest[partition]! ? committed[partition]! : earliest[partition]!
    if (end > start) pending.set(partition, end)
  })
  return pending
}

/** Rejects when the iterator yields nothing for idleTimeoutMs. The timer is always cleared and never keeps the process alive. */
async function nextWithIdleTimeout<T>(iterator: AsyncIterator<T>, idleTimeoutMs: number): Promise<IteratorResult<T>> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new IdleTimeoutError(`No message from feedback.dlq for ${idleTimeoutMs} ms before the end of the range`)),
      idleTimeoutMs,
    )
    timer.unref?.()
  })
  const pull = iterator.next()
  pull.catch(() => {}) // a pull abandoned after the timeout must not become an unhandled rejection
  try {
    return await Promise.race([pull, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** Fire and forget: closing the iterator must not delay or replace the result or the original error. */
function closeQuietly(iterator: AsyncIterator<unknown>): void {
  try {
    Promise.resolve(iterator.return?.()).catch(() => {})
  } catch {
    // a synchronous throw from return() is ignored on purpose
  }
}

/**
 * Walks the records of a snapshot range of feedback.dlq: republishes classification_failed messages and skips the rest.
 * An offset is committed only after its record is handled (publish resolved, or skipped). Commits go out in batches:
 * committing the last handled record of a partition commits everything before it in that partition.
 */
export async function reprocess(
  records: AsyncIterable<DlqRecord>,
  pending: Map<number, bigint>,
  deps: ReprocessDeps,
): Promise<ReprocessSummary> {
  const summary: ReprocessSummary = { sent: 0, skipped: {} }
  if (pending.size === 0) return summary

  const lastHandled = new Map<number, DlqRecord>()
  const donePartitions = new Set<number>()
  let handledInBatch = 0

  const flush = async (): Promise<void> => {
    const batch = [...lastHandled.values()]
    lastHandled.clear()
    handledInBatch = 0
    if (deps.dryRun) return
    for (const record of batch) await record.commit()
  }

  const iterator = records[Symbol.asyncIterator]()
  try {
    while (donePartitions.size < pending.size) {
      const next = await nextWithIdleTimeout(iterator, deps.idleTimeoutMs)
      if (next.done) throw new RangeEndedError('feedback.dlq ended before the end of the range')
      const record = next.value
      const end = pending.get(record.partition)
      if (end === undefined || record.offset >= end) continue

      const plan = planReprocess(record.value, deps.now)
      const offset = String(record.offset)
      if (plan.action === 'republish') {
        const { message, errorName } = plan
        const label = `${printableId(message.id)} (offset ${offset}, ${errorName ?? '-'})`
        if (deps.dryRun) {
          deps.print(`would send ${label}`)
        } else {
          await deps.publish('feedback.received', message.id, message)
          deps.print(`sent ${label}`)
        }
        summary.sent++
      } else {
        deps.print(`skipped ${plan.id === null ? '-' : printableId(plan.id)} ${plan.reason} (offset ${offset})`)
        summary.skipped[plan.reason] = (summary.skipped[plan.reason] ?? 0) + 1
      }

      const previous = lastHandled.get(record.partition)
      if (previous === undefined || record.offset > previous.offset) lastHandled.set(record.partition, record)
      handledInBatch++
      if (record.offset + 1n >= end) donePartitions.add(record.partition)
      if (handledInBatch >= deps.batchSize) await flush()
    }
    await flush()
  } finally {
    closeQuietly(iterator)
  }
  return summary
}

export function formatSummary(summary: ReprocessSummary, dryRun: boolean): string {
  const entries = Object.entries(summary.skipped).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const skipped = entries.reduce((sum, [, count]) => sum + count, 0)
  const head = dryRun
    ? `Dry run: ${summary.sent} would be sent, ${skipped} skipped`
    : `Done: ${summary.sent} sent, ${skipped} skipped`
  return skipped > 0 ? `${head} (${entries.map(([reason, count]) => `${reason}=${count}`).join(', ')})` : head
}

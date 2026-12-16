// Run with `npm run reprocess-dlq -- [--dry-run]` (builds first, then runs dist/scripts/reprocess-dlq.js),
// or `docker compose run --rm --no-deps reprocess-dlq [--dry-run]`.
// Re-sends classification_failed messages from feedback.dlq to feedback.received; progress lives in the
// consumer group `dlq-reprocessor`, so a repeated run continues where the previous one stopped.
import { parseArgs } from 'node:util'
import { ListOffsetTimestamps } from '@platformatic/kafka'
import { loadConfig } from '../config.js'
import { IDLE_TIMEOUT_MS, REPROCESS_BATCH_SIZE, formatSummary, pendingPartitions, reprocess, type DlqRecord } from '../dlq/run.js'
import { consumeCommitted, createGroupConsumer, createPublisher, type Publisher } from '../kafka.js'
import { thrownName } from '../messages.js'

const TOPIC = 'feedback.dlq'
const GROUP = 'dlq-reprocessor'

// Never error.message: broker errors can embed message payloads (ticket text).
function logError(event: string, error: unknown): void {
  console.error(JSON.stringify({ time: new Date().toISOString(), service: 'reprocess-dlq', level: 'error', event, errorName: thrownName(error) }))
}

class OffsetMismatch extends Error {} // already logged under its own event

let values: { 'dry-run'?: boolean | undefined }
try {
  ;({ values } = parseArgs({ options: { 'dry-run': { type: 'boolean' } }, strict: true }))
} catch {
  console.error('Usage: reprocess-dlq [--dry-run]')
  process.exit(1)
}
const dryRun = values['dry-run'] === true

type Stream = Awaited<ReturnType<typeof consumeCommitted>>
let stream: Stream | undefined
let publisher: Publisher | undefined
let consumer: ReturnType<typeof createGroupConsumer> | undefined
let exitCode = 0

try {
  const config = loadConfig()
  consumer = createGroupConsumer(config.kafkaBrokers, GROUP)
  publisher = createPublisher(config.kafkaBrokers)

  // First: join the group, so that listCommittedOffsets below sees the group's own offsets.
  stream = await consumeCommitted(consumer, TOPIC)

  const latest = (await consumer.listOffsets({ topics: [TOPIC] })).get(TOPIC) ?? []
  const earliest = (await consumer.listOffsets({ topics: [TOPIC], timestamp: ListOffsetTimestamps.EARLIEST })).get(TOPIC) ?? []
  const partitions = latest.map((_end, partition) => partition)
  const committedRaw = (await consumer.listCommittedOffsets({ topics: [{ topic: TOPIC, partitions }] })).get(TOPIC) ?? []
  if (earliest.length !== latest.length || committedRaw.length !== latest.length) {
    // Reported under its own event; no message text is logged.
    logError('offset arrays do not line up', new Error('offset arrays differ in length'))
    throw new OffsetMismatch()
  }
  // The arrays have the same length; an undefined entry means "nothing committed yet" and is treated as -1n.
  const committed = partitions.map((partition) => committedRaw[partition] ?? -1n)

  const pending = pendingPartitions(latest, earliest, committed)
  if (pending.size === 0) {
    console.log('Nothing to reprocess')
  } else {
    const publish = publisher.publish.bind(publisher)
    const records: AsyncIterable<DlqRecord> = {
      async *[Symbol.asyncIterator]() {
        for await (const message of stream as Stream) {
          yield {
            partition: message.partition,
            offset: message.offset,
            value: message.value,
            commit: async () => {
              await message.commit()
            },
          }
        }
      },
    }
    const summary = await reprocess(records, pending, {
      publish,
      print: (line) => console.log(line),
      now: () => Date.now(),
      dryRun,
      batchSize: REPROCESS_BATCH_SIZE,
      idleTimeoutMs: IDLE_TIMEOUT_MS,
    })
    console.log(formatSummary(summary, dryRun))
  }
} catch (error) {
  if (!(error instanceof OffsetMismatch)) logError('reprocess failed', error)
  exitCode = 1
}

// Each step is attempted even if an earlier one fails, and the whole close is time-boxed to 5 s
// (as closeAll in classifier/main.ts, but the timer is not unref'd: with no live handle Node would exit 13 on the pending await).
// The consumer is closed directly: consumeCommitted may reject after the group was joined. Leaving the group cleanly keeps the next run from waiting on a rebalance.
const steps = [() => stream?.close(), () => consumer?.close(), () => publisher?.close()]
const closing = (async () => {
  for (const step of steps) await Promise.resolve(step()).catch(() => undefined)
})()
await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, 5000))])
process.exit(exitCode)

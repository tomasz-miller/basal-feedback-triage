import { loadConfig } from '../config.js'
import { createDb, createPool } from '../db.js'
import { createConsumer, createPublisher } from '../kafka.js'
import { thrownName } from '../messages.js'
import { handleClassified } from './handle.js'

// Every log line is one JSON object. Events carry ids, outcomes and routes, never ticket text.
function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ time: new Date().toISOString(), service: 'router', ...event }))
}

const config = loadConfig()

const pool = createPool(config.databaseUrl)
const db = createDb(pool)
const publisher = createPublisher(config.kafkaBrokers)
// A group id without committed offsets starts from the beginning of the topic: a new ROUTER_GROUP replays every
// classified ticket and re-routes it with the current THRESHOLD. Joins the group; fails if the broker is not
// reachable, and compose restarts the service then.
const stream = await createConsumer(config.kafkaBrokers, config.routerGroup, 'feedback.classified').catch((error: unknown) => {
  console.error(JSON.stringify({ time: new Date().toISOString(), service: 'router', level: 'error', event: 'cannot join the consumer group', errorName: thrownName(error) }))
  process.exit(1)
})

let stopping = false

// Each step is attempted even if an earlier one fails, and the whole close is time-boxed. Leaving the consumer group
// cleanly matters: a member that just disappears blocks the rebalance for its restarted replacement until the
// session timeout passes.
async function closeAll(): Promise<void> {
  const steps = [() => stream.close(), () => stream.consumer.close(), () => publisher.close(), () => pool.end()]
  const closing = (async () => {
    for (const step of steps) await step().catch(() => undefined)
  })()
  await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, 5000).unref())])
}

async function shutdown(signal: string): Promise<void> {
  if (stopping) return
  stopping = true
  log({ event: 'shutting down', signal })
  await closeAll()
  process.exit(0)
}

// A database or broker failure is not about the ticket: the message is not committed, the process exits with 1,
// and compose restarts it. The message is redelivered and handleClassified decides again from the stored routing.
async function fail(error: unknown, what: string): Promise<never> {
  stopping = true
  console.error(JSON.stringify({ time: new Date().toISOString(), service: 'router', level: 'error', event: what, errorName: thrownName(error) }))
  await closeAll()
  process.exit(1)
}

process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))

const deps = {
  db,
  publish: (topic: string, key: string, value: unknown) => publisher.publish(topic, key, value),
  threshold: config.threshold,
  log,
}

log({ event: 'started', group: config.routerGroup, threshold: config.threshold })

// One message at a time, committed in order and only after it is fully handled (also after the DLQ).
try {
  for await (const message of stream) {
    if (stopping) break
    try {
      await handleClassified(message.value, deps)
    } catch (error) {
      if (stopping) break
      await fail(error, 'handling failed, message not committed')
    }
    if (stopping) break
    try {
      await message.commit()
    } catch (error) {
      if (stopping) break
      await fail(error, 'commit failed')
    }
  }
} catch (error) {
  if (!stopping) await fail(error, 'consumer stream failed')
}
// The stream ended without a shutdown request: exit non-zero so that compose restarts the service.
if (!stopping) await fail(new Error('consumer stream ended'), 'consumer stream ended')

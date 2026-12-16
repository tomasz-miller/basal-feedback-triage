import { UnsupportedModelError } from '../basal/profiles.js'
import { LmStudioTransport } from '../basal/transport/lmstudio.js'
import { assertHasRecordings, loadRecordingsFile, MockTransport } from '../basal/transport/mock.js'
import type { Transport } from '../basal/types.js'
import { loadConfig } from '../config.js'
import { classify } from '../decision/classify.js'
import { createDb, createPool } from '../db.js'
import { createConsumer, createPublisher } from '../kafka.js'
import { thrownName } from '../messages.js'
import { handleReceived } from './handle.js'
import { settleBy } from './settle-by.js'

// Every log line is one JSON object. Events carry ids, outcomes and error names, never ticket text.
function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ time: new Date().toISOString(), service: 'classifier', ...event }))
}

const config = loadConfig()

const RECORDINGS_PATH = 'fixtures/recordings.json'

// A missing, empty or malformed recordings file is a deployment error: fail at start (exit 1, compose restarts the
// service and the log says why) instead of sending every ticket to the DLQ.
// (Live mode must not check Basal here: it may be down at start, and the service waits for it.)
async function createTransport(): Promise<Transport> {
  if (config.basalMode === 'live') return new LmStudioTransport(config.lmStudioUrl)
  try {
    const packs = await loadRecordingsFile(RECORDINGS_PATH)()
    assertHasRecordings(packs, RECORDINGS_PATH)
    // 'truthful' replays the recorded latency uncapped; a number caps the replay delay at that many ms.
    return new MockTransport(() => Promise.resolve(packs), config.basalMockDelay === 'truthful' ? Infinity : config.basalMockDelay)
  } catch (error) {
    console.error(
      JSON.stringify({
        time: new Date().toISOString(),
        service: 'classifier',
        level: 'error',
        event: 'recordings unusable in mock mode',
        errorName: thrownName(error),
        detail: error instanceof Error ? error.message : undefined,
      }),
    )
    process.exit(1)
  }
}

const transport = await createTransport()

const pool = createPool(config.databaseUrl)
const db = createDb(pool)
const publisher = createPublisher(config.kafkaBrokers)
// Joins the group; fails if the broker is not reachable, and compose restarts the service then.
const stream = await createConsumer(config.kafkaBrokers, 'classifier', 'feedback.received').catch((error: unknown) => {
  console.error(JSON.stringify({ time: new Date().toISOString(), service: 'classifier', level: 'error', event: 'cannot join the consumer group', errorName: thrownName(error) }))
  process.exit(1)
})

// Aborts a pause between Basal attempts on shutdown. Basal calls are not aborted: each one ends within
// BASAL_CALL_TIMEOUT_MS, and the process exits when the shutdown has closed everything.
const shutdownSignal = new AbortController()
let stopping = false

function sleep(ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (shutdownSignal.signal.aborted) {
      reject(new Error('shutting down'))
      return
    }
    const timer = setTimeout(() => {
      shutdownSignal.signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('shutting down'))
    }
    shutdownSignal.signal.addEventListener('abort', onAbort, { once: true })
  })
}

// Each step is attempted even if an earlier one fails, and the whole close is time-boxed. Leaving the consumer group
// cleanly matters: a member that just disappears blocks the rebalance for its restarted replacement until the
// session timeout (60 s) passes.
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
  shutdownSignal.abort()
  await closeAll()
  process.exit(0)
}

// A database or broker failure is not about the ticket: the message is not committed, the process exits with 1,
// and compose restarts it. The message is redelivered and handleReceived replays it from the stored record.
async function fail(error: unknown, what: string, detail?: string): Promise<never> {
  stopping = true
  shutdownSignal.abort()
  console.error(JSON.stringify({ time: new Date().toISOString(), service: 'classifier', level: 'error', event: what, errorName: thrownName(error), ...(detail === undefined ? {} : { detail }) }))
  await closeAll()
  process.exit(1)
}

process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))

const deps = {
  // settleBy: an attempt ends by BASAL_CALL_TIMEOUT_MS even if the engine (transport.model()) ignores the signal.
  classify: (text: string, signal: AbortSignal) => settleBy(classify(text, transport, signal), signal),
  db,
  publish: (topic: string, key: string, value: unknown) => publisher.publish(topic, key, value),
  sleep,
  now: () => Date.now(),
  maxWaitMs: config.maxWaitMs,
  callTimeoutMs: config.basalCallTimeoutMs,
  log,
}

log({ event: 'started', basalMode: config.basalMode })

// One message at a time, committed in order and only after it is fully handled (also after the DLQ).
try {
  for await (const message of stream) {
    if (stopping) break
    try {
      await handleReceived(message.value, deps)
    } catch (error) {
      if (stopping) break
      if (error instanceof UnsupportedModelError) {
        // An operator problem, not a ticket problem: the message stays in Kafka and compose restarts the service.
        await fail(error, 'unsupported Basal model loaded in LM Studio, load basal-2.0; message not committed', error.message)
      }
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

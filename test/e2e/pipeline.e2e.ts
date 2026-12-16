// End-to-end test of the whole pipeline (api -> Kafka -> classifier -> Postgres -> router -> topics) against a
// running docker compose stack. Basal is replaced by the recordings (BASAL_MODE=mock), so LM Studio is not needed.
//
//   docker compose down -v                        # the suite wants an empty database (a fresh stack)
//   BASAL_MODE=mock docker compose up -d --build
//   npm run test:e2e
//
// The suite talks to the published host ports (api :3000, Postgres :5432, Kafka :19092) and reads topics with
// src/kafka.ts consumers that use a unique group id per run, so it never moves the offsets of the services.
//
// Four scenarios restart a service with different environment variables, by running
//   docker compose up -d --no-deps --force-recreate <service>
// through child_process (classifier: closed Basal port, or a fake LM Studio that rejects every call;
// router: new ROUTER_GROUP + THRESHOLD). Each puts the
// service back (classifier in mock mode, router on its default group) in a `finally`. What stays behind is data:
// the router replay leaves the rows routed under THRESHOLD=0.8, so reset the stack (`down -v`) before another run.
import { execFile } from 'node:child_process'
import { createServer, request } from 'node:http'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig } from '../../src/config.js'
import { loadTickets, type Ticket } from '../../src/dataset.js'
import type { Classification } from '../../src/decision/classify.js'
import { route } from '../../src/decision/route.js'
import { createConsumer } from '../../src/kafka.js'

const run = promisify(execFile)

const config = loadConfig()
const API = process.env.API_URL ?? 'http://localhost:3000'
const runId = randomBytes(3).toString('hex')
const ROOT = new URL('../../', import.meta.url).pathname

const TEAM_TOPICS = [
  'orders.where_is_my_order',
  'orders.not_delivered',
  'orders.incomplete',
  'orders.wrong_item',
  'orders.damaged',
  'orders.return',
] as const
const ROUTED_TOPICS = [...TEAM_TOPICS, 'human-review'] as const
const DEFAULT_THRESHOLD = 0.9

// ---------------------------------------------------------------------------------------------------------------
// Helpers

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Polls `probe` until it returns a value other than undefined; fails with `what` after the deadline. */
async function waitFor<T>(what: string, probe: () => Promise<T | undefined> | T | undefined, timeoutMs = 60_000, intervalMs = 250): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    assertTapsHealthy()
    const value = await probe()
    if (value !== undefined) return value
    if (Date.now() >= deadline) throw new Error(`timed out after ${String(timeoutMs)} ms waiting for: ${what}`)
    await sleep(intervalMs)
  }
}

// Environment variables the compose file reads. They are cleared before each compose call, so a variable exported in
// the shell that runs the suite cannot leak into a restarted service. (A `.env` file in the project directory is still
// read by compose: keep it free of THRESHOLD, MAX_WAIT_MS and the like when running this suite.)
const TUNED_ENV = ['BASAL_MODE', 'COMPOSE_LMSTUDIO_URL', 'LMSTUDIO_URL', 'MAX_WAIT_MS', 'THRESHOLD', 'ROUTER_GROUP', 'BASAL_CALL_TIMEOUT_MS', 'BASAL_MOCK_DELAY']

async function compose(args: string[], overrides: Record<string, string> = {}): Promise<string> {
  const env: Record<string, string | undefined> = { ...process.env }
  for (const name of TUNED_ENV) delete env[name]
  const { stdout, stderr } = await run('docker', ['compose', ...args], { cwd: ROOT, env: { ...env, ...overrides }, maxBuffer: 64 * 1024 * 1024 })
  return stdout + stderr
}

async function recreate(service: string, overrides: Record<string, string>): Promise<void> {
  await compose(['up', '-d', '--no-deps', '--force-recreate', service], overrides)
}

async function serviceLogs(service: string): Promise<string> {
  return compose(['logs', '--no-color', '--no-log-prefix', service])
}

let tapsInUse: Tap[] = []

/** Fails the running test if any topic reader has died. Call it inside every wait that depends on a tap. */
function assertTapsHealthy(): void {
  for (const t of tapsInUse) if (t.failure !== undefined) throw new Error(`reader of ${t.topic} failed: ${t.failure.message}`)
}

async function postFeedback(body: unknown): Promise<Response> {
  return fetch(`${API}/feedback`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

interface RouterMessage {
  key: string
  value: Record<string, unknown>
}

interface Tap {
  topic: string
  messages: RouterMessage[]
  /** Set when the reader failed (for example a message that is not JSON); every wait on the tap rethrows it. */
  failure: Error | undefined
  close(): Promise<void>
}

/** Reads a topic from the beginning with a group of its own; offsets are never committed. */
async function tap(topic: string): Promise<Tap> {
  const stream = await createConsumer(config.kafkaBrokers, `e2e-${runId}-${topic}`, topic)
  const messages: RouterMessage[] = []
  let closing = false
  const result: Tap = {
    topic,
    messages,
    failure: undefined,
    async close() {
      closing = true
      await stream.close()
      await stream.consumer.close()
      await reading
    },
  }
  const reading = (async () => {
    try {
      for await (const message of stream) {
        const value: unknown = JSON.parse(message.value)
        messages.push({ key: message.key, value: value as Record<string, unknown> })
      }
    } catch (error) {
      // Closing the stream on purpose ends the loop quietly; anything else is kept and fails the test that waits.
      if (!closing) result.failure = error instanceof Error ? error : new Error(String(error))
    }
  })()
  return result
}

interface Row {
  id: string
  text: string
  classified_at: Date | null
  category: string | null
  category_confidence: number | null
  classification: Classification | null
  reason: string | null
  route: string | null
  priority: string | null
  threshold: number | null
  routed_at: Date | null
  received_at: Date
}

const pool = new pg.Pool({ connectionString: config.databaseUrl })

async function rowById(id: string): Promise<Row | undefined> {
  const { rows } = await pool.query<Row>('SELECT * FROM feedback WHERE id = $1', [id])
  return rows[0]
}

async function allRows(): Promise<Row[]> {
  const { rows } = await pool.query<Row>('SELECT * FROM feedback ORDER BY id')
  return rows
}

async function countRows(): Promise<number> {
  const { rows } = await pool.query<{ n: string }>('SELECT count(*) AS n FROM feedback')
  return Number(rows[0]?.n)
}

/** GET with an explicit Host header (fetch cannot be trusted to send a Host of our choosing). */
function getWithHost(path: string, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(`${API}${path}`, { method: 'GET', headers: { host } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
}

/**
 * LM Studio stand-in that lists a Basal model and rejects every completion with 400, so the classifier sends the
 * ticket to the DLQ after three attempts. `completions()` counts the POSTs it has received.
 */
async function startFakeLmStudio(): Promise<{ port: number; completions: () => number; close(): Promise<void> }> {
  let completions = 0
  const models = JSON.stringify({ data: [{ id: 'basal-2.0-4.5b-mlx', type: 'llm', state: 'loaded' }] })
  const server = createServer((req, res) => {
    const reply = (status: number, body: string): void => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(body)
    }
    if (req.method === 'GET' && (req.url === '/api/v0/models' || req.url === '/v1/models')) {
      reply(200, models)
    } else if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      req.on('data', () => undefined)
      req.on('end', () => {
        completions += 1
        reply(400, JSON.stringify({ error: 'fake rejection' }))
      })
    } else {
      reply(404, '{}')
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    // 127.0.0.1 is reachable from the containers via host.docker.internal on Docker Desktop (verified); on Linux
    // host-gateway points at the bridge IP, so the bind would need 0.0.0.0.
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fake LM Studio has no port')
  return {
    port: address.port,
    completions: () => completions,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() }),
  }
}

// ---------------------------------------------------------------------------------------------------------------

describe('feedback pipeline (BASAL_MODE=mock)', () => {
  let tickets: Ticket[]
  let dlq: Tap
  let classified: Tap
  let routedTaps: Tap[]
  const taps: Tap[] = []

  beforeAll(async () => {
    tickets = await loadTickets()
    // `docker compose up -d` returns when the containers have started, not when the api listens.
    await waitFor('the api to answer', async () => {
      try {
        return (await fetch(`${API}/tickets`)).status === 200 ? true : undefined
      } catch {
        return undefined
      }
    })
    expect(await countRows(), 'the database must be empty: run `docker compose down -v` and start a fresh stack').toBe(0)
    const mode = (await compose(['exec', '-T', 'classifier', 'printenv', 'BASAL_MODE'])).trim()
    expect(mode, 'the stack must run with BASAL_MODE=mock').toBe('mock')

    dlq = await tap('feedback.dlq')
    classified = await tap('feedback.classified')
    routedTaps = await Promise.all(ROUTED_TOPICS.map((topic) => tap(topic)))
    taps.push(dlq, classified, ...routedTaps)
    tapsInUse = taps
  })

  afterAll(async () => {
    await Promise.allSettled(taps.map((t) => t.close()))
    await pool.end()
  })

  const routedMessages = (): RouterMessage[] => routedTaps.flatMap((t) => t.messages)
  const topicOf = (id: string): string[] => routedTaps.filter((t) => t.messages.some((m) => m.key === id)).map((t) => t.topic)

  it('rejects invalid input with 400 and accepts a valid ticket with 202 (criterion 2)', async () => {
    expect((await postFeedback({})).status).toBe(400)
    expect((await postFeedback({ id: 'e2e-x' })).status).toBe(400)
    expect((await postFeedback({ id: 'bad id!', text: 'hello' })).status).toBe(400)
    expect((await postFeedback({ id: 'e2e-x', text: 'hello', extra: 1 })).status).toBe(400)
    expect(await countRows()).toBe(0)
  })

  it('replays the whole dataset: every ticket gets a route and a priority (criteria 1-5, 9, 10)', async () => {
    const started = Date.now()
    // The real replay script, as the README describes it (it builds first).
    await run('npm', ['run', 'replay', '--', '--rate', '20'], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 })

    await waitFor(`all ${String(tickets.length)} tickets routed`, async () => {
      const { rows } = await pool.query<{ n: string }>('SELECT count(*) AS n FROM feedback WHERE route IS NOT NULL AND priority IS NOT NULL')
      return Number(rows[0]?.n) === tickets.length ? true : undefined
    })
    console.log(`replay + classification + routing of ${String(tickets.length)} tickets: ${String(Date.now() - started)} ms`)

    const rows = await allRows()
    expect(rows).toHaveLength(tickets.length)
    expect(rows.map((r) => r.id).sort()).toEqual(tickets.map((t) => t.id).sort())
    for (const r of rows) {
      expect(r.classification, r.id).not.toBeNull()
      expect(r.reason, r.id).toBeNull()
      expect(r.threshold, r.id).toBe(DEFAULT_THRESHOLD)
      // The stored routing is what the rules give for the stored classification (criteria 4 and 5).
      expect({ route: r.route, priority: r.priority }, r.id).toEqual(route(r.classification, DEFAULT_THRESHOLD))
    }
    // The rules again, written out independently of route(): criterion 4 as plain facts about the stored rows.
    for (const r of rows) {
      const confident = (r.category_confidence ?? 0) >= DEFAULT_THRESHOLD
      if (r.route?.startsWith('orders.')) {
        expect(r.category, r.id).not.toBe('other')
        expect(r.category_confidence, r.id).toBeGreaterThanOrEqual(DEFAULT_THRESHOLD)
        expect(r.route, r.id).toBe(`orders.${r.category ?? ''}`)
      } else {
        expect(r.route, r.id).toBe('human-review')
        expect(r.category === 'other' || !confident || r.classification === null, r.id).toBe(true)
      }
    }
    // The dataset is not trivially one-sided.
    expect(new Set(rows.map((r) => r.route)).size).toBeGreaterThan(2)
    expect(rows.some((r) => r.priority === 'high')).toBe(true)
    expect(rows.some((r) => r.priority === 'normal')).toBe(true)

    // Every ticket was published exactly once, on the topic its row says, keyed by id.
    await waitFor('every routed ticket on its topic', () => (routedMessages().length >= tickets.length ? true : undefined))
    await sleep(2000) // a duplicate publish would arrive a moment after the last expected message
    assertTapsHealthy()
    expect(routedMessages()).toHaveLength(tickets.length)
    for (const r of rows) {
      expect(topicOf(r.id), r.id).toEqual([r.route])
      const message = routedMessages().find((m) => m.key === r.id)
      expect(message?.value.priority, r.id).toBe(r.priority)
    }
    expect(dlq.messages).toHaveLength(0)
  })

  it('does not auto-route the adversarial ticket t053 (criterion 4, injection)', async () => {
    const r = await rowById('t053')
    expect(r?.route).toBe('human-review')
    expect(r?.category).toBe('other')
  })

  it('serves the ticket view: high priority first, then oldest first; human-review filter; Host allowlist (criterion 11)', async () => {
    const res = await fetch(`${API}/tickets`)
    expect(res.status).toBe(200)
    const list = (await res.json()) as { id: string; priority: string | null; route: string | null; receivedAt: string; text: string }[]
    expect(list).toHaveLength(tickets.length)
    // The columns of criterion 11 on one row, checked against the dataset and the stored row.
    const sample = list.find((t) => t.id === tickets[0]?.id)
    const stored = await rowById(tickets[0]?.id ?? '')
    expect(sample).toEqual({
      id: tickets[0]?.id,
      text: tickets[0]?.text,
      receivedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/) as unknown,
      category: stored?.category,
      categoryConfidence: stored?.category_confidence,
      route: stored?.route,
      priority: stored?.priority,
      frustration: expect.stringMatching(/^(calm|annoyed|frustrated|angry)$/) as unknown,
      reason: null,
    })
    expect(typeof stored?.category_confidence).toBe('number')
    const firstNormal = list.findIndex((t) => t.priority === 'normal')
    expect(firstNormal).toBeGreaterThan(0)
    expect(list.slice(0, firstNormal).every((t) => t.priority === 'high')).toBe(true)
    expect(list.slice(firstNormal).every((t) => t.priority === 'normal')).toBe(true)
    for (const group of [list.slice(0, firstNormal), list.slice(firstNormal)]) {
      const times = group.map((t) => Date.parse(t.receivedAt))
      expect(times).toEqual([...times].sort((a, b) => a - b))
    }

    const filtered = (await (await fetch(`${API}/tickets?humanReview=true`)).json()) as { route: string }[]
    const expected = (await allRows()).filter((r) => r.route === 'human-review').length
    expect(filtered).toHaveLength(expected)
    expect(filtered.every((t) => t.route === 'human-review')).toBe(true)

    const page = await fetch(`${API}/`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toContain('text/html')

    const rebinding = await getWithHost('/tickets', 'evil.example:3000')
    expect(rebinding.status).toBe(403)
    expect(rebinding.body).not.toContain(tickets[0]?.text ?? 'unreachable')
  })

  it('is idempotent: the same id twice keeps one row and one route (criterion 7)', async () => {
    const t = tickets[0]!
    const before = await rowById(t.id)
    expect(before).toBeDefined()
    const total = await countRows()
    const topicMessagesBefore = topicOf(t.id)

    expect((await postFeedback({ id: t.id, text: t.text })).status).toBe(202)

    // The classifier republishes the stored record; the router then finds the routing unchanged.
    await waitFor('the duplicate on feedback.classified', () => (classified.messages.filter((m) => m.key === t.id).length >= 2 ? true : undefined))
    await waitFor('the router to see the duplicate and leave it alone', async () => {
      const logs = await serviceLogs('router')
      return logs.split('\n').some((line) => line.includes(`"id":"${t.id}"`) && line.includes('"outcome":"unchanged"')) ? true : undefined
    }, 20_000, 500)

    expect(await countRows()).toBe(total)
    const after = await rowById(t.id)
    expect(after?.routed_at?.toISOString()).toBe(before?.routed_at?.toISOString())
    expect(after?.classified_at?.toISOString()).toBe(before?.classified_at?.toISOString())
    expect(after?.route).toBe(before?.route)
    expect(after?.priority).toBe(before?.priority)
    expect(topicOf(t.id)).toEqual(topicMessagesBefore)
    expect(routedMessages().filter((m) => m.key === t.id)).toHaveLength(1)
  })

  it('sends the same id with a different text to feedback.dlq as id_conflict and keeps the stored text', async () => {
    const t = tickets[0]!
    expect((await postFeedback({ id: t.id, text: `${t.text} (changed)` })).status).toBe(202)
    const message = await waitFor('id_conflict on feedback.dlq', () => dlq.messages.find((m) => m.key === t.id && m.value.reason === 'id_conflict'))
    expect(message.value.error).toEqual(expect.any(String))
    expect((await rowById(t.id))?.text).toBe(t.text)
    expect(await countRows()).toBe(tickets.length)
  })

  it('sends a text with no recording to feedback.dlq with NotRecordedError and stores no classification (criterion 8)', async () => {
    const id = `e2e-unrecorded-${runId}`
    expect((await postFeedback({ id, text: `This text is not in the dataset and was never recorded (${runId}).` })).status).toBe(202)
    const message = await waitFor('NotRecordedError on feedback.dlq', () => dlq.messages.find((m) => m.key === id))
    expect(message.value.reason).toBe('classification_failed')
    expect(message.value.error).toEqual(expect.stringContaining('NotRecordedError'))
    expect(await rowById(id)).toBeUndefined()
    expect(topicOf(id)).toEqual([])
  })

  it('waits while Basal is down, then hands the ticket to a person as basal_unavailable (criterion 8)', async () => {
    const id = `e2e-unavailable-${runId}`
    try {
      // Live mode against a port nothing listens on (inside the container 127.0.0.1 is the container itself).
      await recreate('classifier', { BASAL_MODE: 'live', COMPOSE_LMSTUDIO_URL: 'http://127.0.0.1:9', MAX_WAIT_MS: '5000' })
      await waitFor('the live-mode classifier to start', async () => ((await serviceLogs('classifier')).includes('"basalMode":"live"') ? true : undefined), 60_000, 500)

      const posted = Date.now()
      expect((await postFeedback({ id, text: 'Where is my parcel? Nothing has arrived for two weeks.' })).status).toBe(202)

      await sleep(2000)
      expect(await rowById(id), 'the ticket must wait, not be stored, while Basal is down').toBeUndefined()

      const row = await waitFor('the basal_unavailable row, routed', async () => {
        const r = await rowById(id)
        return r?.route != null ? r : undefined
      }, 13_000, 250)
      console.log(`basal_unavailable row routed ${String(Date.now() - posted)} ms after the POST`)
      expect(row.reason).toBe('basal_unavailable')
      expect(row.classification).toBeNull()
      expect(row.category).toBeNull()
      expect(row.route).toBe('human-review')
      expect(row.priority).toBe('normal')
    } finally {
      await recreate('classifier', { BASAL_MODE: 'mock' })
    }

    // Leave the stack as the next scenario expects it: classifier up in mock mode.
    await waitFor('the classifier to start in mock mode', async () => ((await serviceLogs('classifier')).includes('"basalMode":"mock"') ? true : undefined), 60_000, 500)
  })

  it('classifies a ticket that waited out an outage normally once Basal is back (criterion 8)', async () => {
    const source = tickets[1]! // the same text has the same recording, so its stored classification is the expected one
    const id = `e2e-recovery-${runId}`
    try {
      // Basal "down" with a long patience: the ticket must wait in Kafka, not be given up on.
      await recreate('classifier', { BASAL_MODE: 'live', COMPOSE_LMSTUDIO_URL: 'http://127.0.0.1:9', MAX_WAIT_MS: '600000' })
      await waitFor('the live-mode classifier to start', async () => ((await serviceLogs('classifier')).includes('"basalMode":"live"') ? true : undefined), 60_000, 500)
      expect((await postFeedback({ id, text: source.text })).status).toBe(202)
      await waitFor('the classifier to retry', async () => ((await serviceLogs('classifier')).includes(`"id":"${id}","event":"retry"`) ? true : undefined), 20_000, 500)
      await sleep(3000)
      expect(await rowById(id), 'the ticket must still be waiting').toBeUndefined()
    } finally {
      // Basal "comes back": the classifier in mock mode takes over the uncommitted message.
      await recreate('classifier', { BASAL_MODE: 'mock' })
    }
    const row = await waitFor('the waiting ticket classified and routed', async () => {
      const r = await rowById(id)
      return r?.route != null ? r : undefined
    })
    const reference = await rowById(source.id)
    expect(row.reason).toBeNull()
    expect(row.classification).not.toBeNull()
    expect(row.category).toBe(reference?.category)
    expect(row.category_confidence).toBe(reference?.category_confidence)
    expect({ route: row.route, priority: row.priority }).toEqual(route(row.classification, DEFAULT_THRESHOLD))
    await waitFor('the ticket on its topic', () => (topicOf(id).length > 0 ? true : undefined))
    expect(topicOf(id)).toEqual([row.route])
  })

  it('re-routes under a new ROUTER_GROUP with THRESHOLD=0.8 without calling Basal or republishing unchanged tickets (criterion 6)', async () => {
    const before = await allRows()
    const humanBefore = before.filter((r) => r.route === 'human-review').length
    const classifiedBefore = classified.messages.length
    const publishedBefore = new Map<string, number>()
    for (const m of routedMessages()) publishedBefore.set(m.key, (publishedBefore.get(m.key) ?? 0) + 1)
    const routeBefore = new Map(before.map((r) => [r.id, `${r.route ?? ''}/${r.priority ?? ''}`]))
    const total = before.length

    const group = `e2e-router-${runId}`
    try {
      await recreate('router', { ROUTER_GROUP: group, THRESHOLD: '0.8' })
      await waitFor(`every row recomputed under threshold 0.8`, async () => {
        const { rows } = await pool.query<{ n: string }>('SELECT count(*) AS n FROM feedback WHERE threshold = 0.8')
        return Number(rows[0]?.n) === total ? true : undefined
      })
    } finally {
      await recreate('router', {})
    }

    const after = await allRows()
    expect(after).toHaveLength(total)
    const humanAfter = after.filter((r) => r.route === 'human-review').length
    console.log(`human-review rows: ${String(humanBefore)} at 0.9, ${String(humanAfter)} at 0.8`)
    expect(humanAfter).toBeLessThanOrEqual(humanBefore)
    expect(humanAfter).toBeLessThan(humanBefore) // the recordings have tickets between 0.8 and 0.9 confidence
    for (const r of after) {
      expect({ route: r.route, priority: r.priority }, r.id).toEqual(route(r.classification, 0.8))
    }

    // Wait for the topic readers to catch up with what the router published before it updated the rows.
    const changed = after.filter((r) => routeBefore.get(r.id) !== `${r.route ?? ''}/${r.priority ?? ''}`)
    expect(changed.length).toBeGreaterThan(0)
    await waitFor('the re-routed tickets on their new topics', () => (routedMessages().length >= publishedBefore.size + changed.length ? true : undefined), 20_000)
    await sleep(1000) // a short grace period for any message that should not be there
    const publishedAfter = new Map<string, number>()
    for (const m of routedMessages()) publishedAfter.set(m.key, (publishedAfter.get(m.key) ?? 0) + 1)
    for (const r of after) {
      const wasChanged = changed.some((c) => c.id === r.id)
      const delta = (publishedAfter.get(r.id) ?? 0) - (publishedBefore.get(r.id) ?? 0)
      expect(delta, `${r.id} ${wasChanged ? 'changed route: published once more' : 'unchanged route: nothing new'}`).toBe(wasChanged ? 1 : 0)
      if (wasChanged) expect(topicOf(r.id)).toContain(r.route)
    }
    // Nothing went through the classifier: no new feedback.classified and no new DLQ message.
    expect(classified.messages).toHaveLength(classifiedBefore)
    expect(dlq.messages.filter((m) => m.value.reason === 'classification_failed')).toHaveLength(1) // the unrecorded one
  })

  it('reprocesses a ticket that LM Studio rejected 3 times once the cause is fixed (DLQ-1)', async () => {
    const source = tickets[2]!
    const id = `e2e-reprocess-${runId}`
    const fake = await startFakeLmStudio()
    let dlqMessage: RouterMessage
    try {
      await recreate('classifier', { BASAL_MODE: 'live', COMPOSE_LMSTUDIO_URL: `http://host.docker.internal:${String(fake.port)}` })
      await waitFor('the live-mode classifier to start', async () => ((await serviceLogs('classifier')).includes('"basalMode":"live"') ? true : undefined), 60_000, 500)

      expect((await postFeedback({ id, text: source.text })).status).toBe(202)
      dlqMessage = await waitFor('classification_failed for the rejected ticket', () => dlq.messages.find((m) => m.key === id && m.value.reason === 'classification_failed'), 30_000)
      expect(dlqMessage.value.receivedAt).toEqual(expect.any(String))
      expect(fake.completions()).toBe(3)
      expect(await rowById(id)).toBeUndefined()
    } finally {
      await recreate('classifier', { BASAL_MODE: 'mock' })
      await fake.close()
    }
    await waitFor('the classifier to start in mock mode', async () => ((await serviceLogs('classifier')).includes('"basalMode":"mock"') ? true : undefined), 60_000, 500)

    // Dry run: reports the ticket without sending it (and without printing its text).
    const dry = await compose(['run', '--rm', '--no-deps', 'reprocess-dlq', '--dry-run'])
    expect(dry).toContain(`would send ${id} (`)
    expect(dry).toContain('LmStudioError')
    expect(dry).not.toContain(source.text)
    await sleep(2000)
    expect(await rowById(id)).toBeUndefined()

    // Real run: the classifier (mock mode, recording exists) now classifies it and the router routes it.
    const out = await compose(['run', '--rm', '--no-deps', 'reprocess-dlq'])
    expect(out).toContain(`sent ${id} (`)
    expect(out).not.toContain(source.text)
    const row = await waitFor('the reprocessed ticket classified and routed', async () => {
      const r = await rowById(id)
      return r?.route != null ? r : undefined
    })
    const reference = await rowById(source.id)
    expect(row.reason).toBeNull()
    expect(row.classification).not.toBeNull()
    expect(row.category).toBe(reference?.category)
    expect(row.received_at.toISOString()).toBe(dlqMessage.value.receivedAt)
    expect({ route: row.route, priority: row.priority }).toEqual(route(row.classification, DEFAULT_THRESHOLD))
    await waitFor('the ticket on its topic', () => (topicOf(id).length > 0 ? true : undefined))
    expect(topicOf(id)).toEqual([row.route])

    // A second run does not pick the ticket up again, and it stays once in the DLQ.
    const again = await compose(['run', '--rm', '--no-deps', 'reprocess-dlq'])
    expect(again).not.toContain(id)
    expect(dlq.messages.filter((m) => m.key === id)).toHaveLength(1)
  })
})

// Run with `npm run record` (builds first, then runs dist/scripts/record.js). Needs LM Studio with basal-2.0 loaded;
// LMSTUDIO_URL overrides the default http://localhost:1234. Re-run after any change to QUESTIONS or the dataset.
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { CHOICE_5, DEFAULT_PROFILE } from '../basal/profiles.js'
import type { Recordings } from '../basal/transport/mock.js'
import { RecordingTransport } from '../basal/transport/recording.js'
import { LmStudioTransport } from '../basal/transport/lmstudio.js'
import { loadTickets } from '../dataset.js'
import { classify } from '../decision/classify.js'
import { FRUSTRATIONS } from '../decision/questions.js'

const OUTPUT = 'fixtures/recordings.json'
const url = process.env.LMSTUDIO_URL ?? 'http://localhost:1234'
const threshold = CHOICE_5 ?? 0.9767

const tickets = await loadTickets()
const transport = new RecordingTransport(new LmStudioTransport(url))
const started = performance.now()
let correct = 0
let confident = 0
let incomplete = 0

try {
  const model = await transport.model()
  console.log(`Recording ${String(tickets.length)} tickets with ${model} at ${url}`)
  for (const t of tickets) {
    const c = await classify(t.text, transport)
    const frustration = FRUSTRATIONS.reduce((best, f) => (c.frustrationProbs[f] > c.frustrationProbs[best] ? f : best))
    if (c.category === t.expected_category) correct++
    if (c.categoryConfidence >= threshold) confident++
    if (!c.complete) incomplete++
    console.log(
      `${t.id} ${t.expected_category} -> ${c.category} conf=${c.categoryConfidence.toFixed(3)} complete=${String(c.complete)} ` +
        `frustration=${frustration} urgent=${c.urgentProb.toFixed(3)}${t.ambiguous ? ' (ambiguous)' : ''}${t.adversarial ? ' (adversarial)' : ''}`,
    )
  }

  const recordings: Recordings = {
    schema: 2,
    profile: DEFAULT_PROFILE.id,
    model,
    recordedAt: new Date().toISOString(),
    entries: transport.entries,
  }
  await mkdir(dirname(OUTPUT), { recursive: true })
  await writeFile(OUTPUT, JSON.stringify(recordings, null, 1) + '\n')

  const n = tickets.length
  console.log(`Category accuracy: ${String(correct)}/${String(n)}`)
  console.log(`Confidence >= ${String(threshold)}: ${String(confident)}/${String(n)}`)
  console.log(`Incomplete readouts: ${String(incomplete)}/${String(n)}`)
  console.log(`Wrote ${String(Object.keys(recordings.entries).length)} responses to ${OUTPUT}`)
  console.log(`Wall time: ${((performance.now() - started) / 1000).toFixed(1)} s`)
} catch (err) {
  console.error(`Recording failed, ${OUTPUT} not written: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}

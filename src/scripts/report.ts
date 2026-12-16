// Run with `npm run report` (builds first, then runs dist/scripts/report.js): reads the stored classifications from
// Postgres (DATABASE_URL). `npm run report -- --from-recordings` classifies the dataset from fixtures/recordings.json
// instead, so the report can be produced without the stack. Prints figures and ids only, never ticket text.
import { parseArgs } from 'node:util'
import { loadRecordingsFile, MockTransport } from '../basal/transport/mock.js'
import { loadConfig } from '../config.js'
import { loadTickets } from '../dataset.js'
import { classify } from '../decision/classify.js'
import { createPool, listClassifications } from '../db.js'
import { computeReport, formatReport, REPORT_THRESHOLDS, type ReportInput } from '../report.js'

const RECORDINGS_PATH = 'fixtures/recordings.json'

try {
  const { values } = parseArgs({ options: { 'from-recordings': { type: 'boolean', default: false } } })
  const tickets = await loadTickets()
  let rows: ReportInput[]
  let source: string
  if (values['from-recordings']) {
    // Delay 0: the recorded latency is irrelevant here.
    const transport = new MockTransport(loadRecordingsFile(RECORDINGS_PATH), 0)
    rows = []
    for (const t of tickets) rows.push({ id: t.id, classification: await classify(t.text, transport) })
    source = `${RECORDINGS_PATH} (recorded Basal responses, ${String(tickets.length)} dataset tickets classified offline)`
  } else {
    const pool = createPool(loadConfig().databaseUrl)
    try {
      rows = await listClassifications(pool)
    } finally {
      await pool.end()
    }
    source = 'Postgres table feedback (stored classifications)'
  }
  console.log(formatReport(computeReport(rows, tickets, REPORT_THRESHOLDS), source))
} catch (err) {
  console.error(`Report failed: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}

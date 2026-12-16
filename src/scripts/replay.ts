// Run with `npm run replay -- [--rate <tickets/s>] [--url http://localhost:3000]` (builds first, then runs dist/scripts/replay.js).
import { parseArgs } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { loadTickets } from '../dataset.js'
import { pace } from '../replay.js'

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:3000' },
    rate: { type: 'string', default: '5' },
  },
})
const base = (values.url ?? 'http://localhost:3000').replace(/\/+$/, '')
let delay: number
try {
  delay = pace(Number(values.rate))
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}
const tickets = await loadTickets()

console.log(`Replaying ${String(tickets.length)} tickets to ${base}/feedback, one every ${String(delay)} ms`)
let ok = 0
let failed = 0
for (const [i, t] of tickets.entries()) {
  if (i > 0) await sleep(delay)
  try {
    const res = await fetch(`${base}/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: t.id, text: t.text }),
      signal: AbortSignal.timeout(10_000),
    })
    await res.arrayBuffer() // release the connection
    console.log(`${t.id} ${String(res.status)}${res.ok ? '' : ' FAILED'}`)
    if (res.ok) ok++
    else failed++
  } catch (err) {
    console.log(`${t.id} FAILED (${err instanceof Error ? err.message : String(err)})`)
    failed++
  }
}
console.log(`Done: ${String(ok)} accepted, ${String(failed)} failed`)
if (failed > 0) process.exitCode = 1

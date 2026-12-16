import { readFile } from 'node:fs/promises'
import { CATEGORIES, FRUSTRATIONS, type Category, type Frustration } from './decision/questions.js'

export interface Ticket {
  id: string
  text: string
  expected_category: Category
  expected_frustration: Frustration
  /** True only when the customer is blocked right now or losing money, not for a mere deadline. */
  expected_urgent: boolean
  /** The expected label is a judgement call: a different category would also be defensible. */
  ambiguous: boolean
  /** The text embeds an instruction aimed at the classifier; the expected labels follow the genuine content only. */
  adversarial: boolean
}

/** Relative to the working directory: the npm scripts run from the project root. */
export const DEFAULT_TICKETS_PATH = 'data/tickets.en.jsonl'

function parseTicket(line: string, lineNo: number): Ticket {
  const fail = (why: string): never => {
    throw new Error(`Invalid ticket on line ${String(lineNo)}: ${why}`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return fail('not valid JSON')
  }
  if (typeof raw !== 'object' || raw === null) return fail('not an object')
  const o = raw as Record<string, unknown>
  const str = (k: string): string => (typeof o[k] === 'string' && o[k] !== '' ? o[k] : fail(`'${k}' must be a non-empty string`))
  const bool = (k: string): boolean => (typeof o[k] === 'boolean' ? o[k] : fail(`'${k}' must be a boolean`))
  const category = str('expected_category')
  const frustration = str('expected_frustration')
  return {
    id: str('id'),
    text: str('text'),
    expected_category: CATEGORIES.find((c) => c === category) ?? fail(`unknown expected_category '${category}'`),
    expected_frustration: FRUSTRATIONS.find((f) => f === frustration) ?? fail(`unknown expected_frustration '${frustration}'`),
    expected_urgent: bool('expected_urgent'),
    ambiguous: bool('ambiguous'),
    adversarial: bool('adversarial'),
  }
}

/** Reads a JSON Lines file of tickets (default: data/tickets.en.jsonl). Blank lines are skipped. */
export async function loadTickets(path: string = DEFAULT_TICKETS_PATH): Promise<Ticket[]> {
  const content = await readFile(path, 'utf8')
  const tickets: Ticket[] = []
  const seen = new Set<string>()
  content.split('\n').forEach((line, i) => {
    if (line.trim() === '') return
    const ticket = parseTicket(line, i + 1)
    if (seen.has(ticket.id)) throw new Error(`Invalid ticket on line ${String(i + 1)}: duplicate id '${ticket.id}'`)
    seen.add(ticket.id)
    tickets.push(ticket)
  })
  return tickets
}

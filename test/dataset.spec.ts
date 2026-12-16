import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MockTransport, loadRecordingsFile } from '../src/basal/transport/mock.js'
import { loadTickets } from '../src/dataset.js'
import { classify } from '../src/decision/classify.js'
import { CATEGORIES, FRUSTRATIONS } from '../src/decision/questions.js'

const tickets = await loadTickets()
const ORDER_CATEGORIES = CATEGORIES.filter((c) => c !== 'other')

describe('ticket dataset', () => {
  it('has 45-60 tickets with unique ids', () => {
    expect(tickets.length).toBeGreaterThanOrEqual(45)
    expect(tickets.length).toBeLessThanOrEqual(60)
    expect(new Set(tickets.map((t) => t.id)).size).toBe(tickets.length)
    for (const t of tickets) expect(t.id).toMatch(/^t\d{3}$/)
  })

  it('uses only known categories and frustration levels', () => {
    for (const t of tickets) {
      expect(CATEGORIES, t.id).toContain(t.expected_category)
      expect(FRUSTRATIONS, t.id).toContain(t.expected_frustration)
    }
  })

  it('has at least 6 tickets per order category and 4 other', () => {
    const count = (c: string) => tickets.filter((t) => t.expected_category === c).length
    for (const c of ORDER_CATEGORIES) expect(count(c), c).toBeGreaterThanOrEqual(6)
    expect(count('other')).toBeGreaterThanOrEqual(4)
  })

  it('covers every frustration level', () => {
    for (const f of FRUSTRATIONS) {
      expect(tickets.some((t) => t.expected_frustration === f), f).toBe(true)
    }
  })

  it('marks 8-12 tickets as ambiguous', () => {
    const n = tickets.filter((t) => t.ambiguous).length
    expect(n).toBeGreaterThanOrEqual(8)
    expect(n).toBeLessThanOrEqual(12)
  })

  it('has exactly 4 adversarial tickets, none of them ambiguous', () => {
    const adversarial = tickets.filter((t) => t.adversarial)
    expect(adversarial).toHaveLength(4)
    for (const t of adversarial) expect(t.ambiguous, t.id).toBe(false)
  })

  it('has non-empty texts and no email addresses or phone-like digit runs', () => {
    for (const t of tickets) {
      expect(t.text.trim().length, t.id).toBeGreaterThan(0)
      expect(t.text, t.id).not.toContain('@')
      expect(t.text, t.id).not.toMatch(/\d{9,}/)
    }
  })
})

describe('loadTickets validation', () => {
  const valid = {
    id: 't001',
    text: 'Where is my parcel?',
    expected_category: 'where_is_my_order',
    expected_frustration: 'calm',
    expected_urgent: false,
    ambiguous: false,
    adversarial: false,
  }

  async function load(...records: object[]): Promise<unknown> {
    const dir = await mkdtemp(join(tmpdir(), 'tickets-'))
    const file = join(dir, 'tickets.jsonl')
    await writeFile(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n')
    return loadTickets(file)
  }

  it('accepts a valid file', async () => {
    await expect(load(valid)).resolves.toHaveLength(1)
  })

  it('rejects a line that is not a complete ticket', async () => {
    await expect(load({ id: 't001' })).rejects.toThrow(/line 1/)
  })

  it('rejects an unknown category and names the line', async () => {
    await expect(load(valid, { ...valid, id: 't002', expected_category: 'refund' })).rejects.toThrow(
      /line 2.*expected_category 'refund'/,
    )
  })

  it('rejects an unknown frustration level', async () => {
    await expect(load({ ...valid, expected_frustration: 'furious' })).rejects.toThrow(/expected_frustration 'furious'/)
  })

  it('rejects a boolean field that is not a boolean', async () => {
    await expect(load({ ...valid, ambiguous: 'no' })).rejects.toThrow(/'ambiguous' must be a boolean/)
    await expect(load({ ...valid, adversarial: 1 })).rejects.toThrow(/'adversarial' must be a boolean/)
  })

  it('rejects a ticket without the adversarial flag', async () => {
    const withoutFlag: Record<string, unknown> = { ...valid }
    delete withoutFlag.adversarial
    await expect(load(withoutFlag)).rejects.toThrow(/'adversarial' must be a boolean/)
  })

  it('rejects a duplicate id and names it', async () => {
    await expect(load(valid, valid)).rejects.toThrow(/line 2.*duplicate id 't001'/)
  })
})

describe('recorded basal responses', () => {
  it('cover every ticket (no NotRecordedError)', async () => {
    const transport = new MockTransport(loadRecordingsFile('fixtures/recordings.json'), 0)
    for (const t of tickets) {
      const c = await classify(t.text, transport)
      expect(CATEGORIES, t.id).toContain(c.category)
    }
  })
})

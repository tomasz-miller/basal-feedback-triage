import { describe, expect, it, vi } from 'vitest'
import type { Classification } from '../src/decision/classify.js'
import { createDb, createPool, listClassifications, listTickets, type Queryable } from '../src/db.js'

const classification = {
  category: 'damaged',
  categoryConfidence: 0.95,
  complete: true,
  model: 'basal-2.0-4.5b-mlx',
  latencyMs: 120,
} as Classification

function fakePool(rows: unknown[] = []) {
  const query = vi.fn<Queryable['query']>().mockResolvedValue({ rows, rowCount: 1 })
  return { pool: { query } satisfies Queryable, query }
}

describe('createDb', () => {
  it('saves a classification with parameterized values only and ON CONFLICT DO NOTHING', async () => {
    const { pool, query } = fakePool()
    const text = "x'); DROP TABLE feedback; --"

    await createDb(pool).saveClassification('t-1', text, '2026-01-01T00:00:00.000Z', classification, null)

    const [sql, values] = query.mock.calls[0] ?? []
    expect(sql).toContain('ON CONFLICT (id) DO NOTHING')
    expect(sql).not.toContain('DROP TABLE')
    expect(values).toEqual(['t-1', text, '2026-01-01T00:00:00.000Z', 'damaged', 0.95, true, JSON.stringify(classification), null])
  })

  it('reports whether the insert wrote a row (RETURNING id)', async () => {
    const inserted = fakePool([{ id: 't-1' }])
    await expect(createDb(inserted.pool).saveClassification('t-1', 'x', '2026-01-01T00:00:00.000Z', classification, null)).resolves.toBe(true)
    expect(inserted.query.mock.calls[0]?.[0]).toContain('RETURNING id')

    const skipped = fakePool([])
    await expect(createDb(skipped.pool).saveClassification('t-1', 'x', '2026-01-01T00:00:00.000Z', classification, null)).resolves.toBe(false)
  })

  it('saves a missing classification as NULLs together with the reason', async () => {
    const { pool, query } = fakePool()

    await createDb(pool).saveClassification('t-2', 'text', '2026-01-01T00:00:00.000Z', null, 'basal_unavailable')

    const [, values] = query.mock.calls[0] ?? []
    expect(values).toEqual(['t-2', 'text', '2026-01-01T00:00:00.000Z', null, null, null, null, 'basal_unavailable'])
  })

  it('sets classified_at only when there is a classification', async () => {
    const { pool, query } = fakePool()

    await createDb(pool).saveClassification('t-3', 'text', '2026-01-01T00:00:00.000Z', null, 'basal_unavailable')

    const [sql] = query.mock.calls[0] ?? []
    expect(sql).toMatch(/CASE WHEN \$7::jsonb IS NULL THEN NULL ELSE now\(\) END/)
    expect(sql).not.toMatch(/VALUES \(\$1, \$2, \$3, now\(\)/)
  })

  it('finds a stored record by id with its text and receivedAt, or null', async () => {
    const found = fakePool([
      { text: 'The vase arrived broken.', received_at: new Date('2026-01-01T00:00:00.000Z'), classification, reason: null },
    ])
    expect(await createDb(found.pool).findClassification('t-1')).toEqual({
      text: 'The vase arrived broken.',
      receivedAt: '2026-01-01T00:00:00.000Z',
      classification,
      reason: null,
    })
    expect(found.query).toHaveBeenCalledWith(expect.stringContaining('WHERE id = $1'), ['t-1'])

    const missing = fakePool([])
    expect(await createDb(missing.pool).findClassification('t-9')).toBeNull()
  })

  it('finds a record saved without classification', async () => {
    const { pool } = fakePool([
      { text: 'text', received_at: new Date('2026-01-01T00:00:00.000Z'), classification: null, reason: 'basal_unavailable' },
    ])
    expect(await createDb(pool).findClassification('t-2')).toEqual({
      text: 'text',
      receivedAt: '2026-01-01T00:00:00.000Z',
      classification: null,
      reason: 'basal_unavailable',
    })
  })
})

describe('createDb routing', () => {
  it('reads the stored routing of an id, or null when there is no row', async () => {
    const found = fakePool([{ route: 'orders.damaged', priority: 'high', threshold: 0.9 }])
    expect(await createDb(found.pool).findRouting('t-1')).toEqual({ route: 'orders.damaged', priority: 'high', threshold: 0.9 })
    expect(found.query).toHaveBeenCalledWith(expect.stringContaining('WHERE id = $1'), ['t-1'])

    expect(await createDb(fakePool([]).pool).findRouting('t-9')).toBeNull()
  })

  it('reads a row that was never routed as nulls', async () => {
    const { pool } = fakePool([{ route: null, priority: null, threshold: null }])
    expect(await createDb(pool).findRouting('t-1')).toEqual({ route: null, priority: null, threshold: null })
  })

  it('updates route, priority, threshold and routed_at with explicitly typed, parameterized values', async () => {
    const { pool, query } = fakePool()

    await createDb(pool).saveRouting('t-1', { route: 'orders.damaged', priority: 'high' }, 0.9)

    const [sql, values] = query.mock.calls[0] ?? []
    expect(sql).toMatch(/UPDATE feedback\s+SET route = \$2::text, priority = \$3::text, threshold = \$4::float8, routed_at = now\(\)\s+WHERE id = \$1/)
    expect(values).toEqual(['t-1', 'orders.damaged', 'high', 0.9])
  })

  it('throws when the routing update touched no row', async () => {
    const query = vi.fn<Queryable['query']>().mockResolvedValue({ rows: [], rowCount: 0 })
    await expect(createDb({ query }).saveRouting('t-1', { route: 'human-review', priority: 'normal' }, 0.9)).rejects.toThrow(/exactly one feedback row for id t-1/)
  })

  it('updates only the threshold for a threshold-only change: no route, priority or routed_at in the statement', async () => {
    const { pool, query } = fakePool()

    await createDb(pool).saveThreshold('t-1', 0.8)

    const [sql, values] = query.mock.calls[0] ?? []
    expect(sql).toMatch(/UPDATE feedback SET threshold = \$2::float8 WHERE id = \$1/)
    expect(sql).not.toMatch(/routed_at|route =|priority =/)
    expect(values).toEqual(['t-1', 0.8])
  })

  it('throws when the threshold update touched no row', async () => {
    const query = vi.fn<Queryable['query']>().mockResolvedValue({ rows: [], rowCount: 0 })
    await expect(createDb({ query }).saveThreshold('t-1', 0.8)).rejects.toThrow(/exactly one feedback row/)
  })

  it('throws when the driver reports no row count', async () => {
    const query = vi.fn<Queryable['query']>().mockResolvedValue({ rows: [] })
    await expect(createDb({ query }).saveThreshold('t-1', 0.8)).rejects.toThrow(/updated undefined/)
  })
})

describe('listClassifications', () => {
  it('selects only id and classification, with no ticket text and no parameters', async () => {
    const { pool, query } = fakePool([
      { id: 't-1', classification },
      { id: 't-2', classification: null },
    ])

    const rows = await listClassifications(pool)

    const [sql, values] = query.mock.calls[0] ?? []
    expect(sql).toMatch(/^SELECT id, classification FROM feedback/)
    expect(sql).not.toContain('text')
    expect(values).toEqual([])
    expect(rows).toEqual([
      { id: 't-1', classification },
      { id: 't-2', classification: null },
    ])
  })
})

describe('listTickets', () => {
  const ticketRow = {
    id: 't-1',
    text: 'The vase arrived broken.',
    received_at: new Date('2026-01-01T00:00:00.000Z'),
    category: 'damaged',
    category_confidence: 0.95,
    classification: {
      ...classification,
      frustrationProbs: { calm: 0.1, annoyed: 0.2, frustrated: 0.6, angry: 0.1 },
    },
    reason: null,
    route: 'orders.damaged',
    priority: 'high',
  }

  it('orders routed before unrouted, high before normal, oldest first, and caps the result to the 500 newest tickets', async () => {
    const { pool, query } = fakePool([])

    await listTickets(pool, { humanReviewOnly: false })

    const sql = String(query.mock.calls[0]?.[0])
    expect(sql).toMatch(/ORDER BY \(route IS NULL\), \(priority = 'high'\) DESC, received_at ASC/)
    expect(sql).toMatch(/ORDER BY received_at DESC, id DESC\s+LIMIT 500/)
    expect(sql.indexOf('LIMIT 500')).toBeLessThan(sql.lastIndexOf('ORDER BY (route IS NULL)'))
  })

  it('applies the human-review filter before the cap', async () => {
    const { pool, query } = fakePool([])

    await listTickets(pool, { humanReviewOnly: true })

    const sql = String(query.mock.calls[0]?.[0])
    const filterAt = sql.indexOf("route = 'human-review'")
    expect(filterAt).toBeGreaterThan(-1)
    expect(filterAt).toBeLessThan(sql.indexOf('LIMIT 500'))
  })

  it('filters human-review through a parameter, not through the SQL text', async () => {
    const { pool, query } = fakePool([])

    await listTickets(pool, { humanReviewOnly: true })
    await listTickets(pool, { humanReviewOnly: false })

    const [sql, values] = query.mock.calls[0] ?? []
    expect(sql).toContain("route = 'human-review'")
    expect(sql).toContain('$1::boolean')
    expect(values).toEqual([true])
    expect(query.mock.calls[1]?.[0]).toBe(sql)
    expect(query.mock.calls[1]?.[1]).toEqual([false])
  })

  it('maps a row to a TicketRow with frustration taken as the most probable level', async () => {
    const { pool } = fakePool([ticketRow])

    expect(await listTickets(pool, { humanReviewOnly: false })).toEqual([
      {
        id: 't-1',
        text: 'The vase arrived broken.',
        receivedAt: '2026-01-01T00:00:00.000Z',
        category: 'damaged',
        categoryConfidence: 0.95,
        route: 'orders.damaged',
        priority: 'high',
        frustration: 'frustrated',
        reason: null,
      },
    ])
  })

  it('maps an unclassified, unrouted row to nulls plus the reason', async () => {
    const { pool } = fakePool([
      {
        ...ticketRow,
        category: null,
        category_confidence: null,
        classification: null,
        reason: 'basal_unavailable',
        route: null,
        priority: null,
      },
    ])

    const [ticket] = await listTickets(pool, { humanReviewOnly: false })

    expect(ticket).toMatchObject({
      category: null,
      categoryConfidence: null,
      frustration: null,
      reason: 'basal_unavailable',
      route: null,
      priority: null,
    })
  })
})

describe('createPool', () => {
  it('sets connection, query and statement timeouts and TCP keepalive', async () => {
    const pool = createPool('postgres://u:p@127.0.0.1:1/x')

    expect(pool.options).toMatchObject({
      connectionTimeoutMillis: 5000,
      query_timeout: 12000,
      statement_timeout: 10000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
    })

    await pool.end()
  })
})

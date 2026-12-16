import pg from 'pg'
import { frustrationOf, type TicketRow } from './tickets.js'
import type { Classification } from './decision/classify.js'
import type { Routing } from './decision/route.js'

export type UnavailableReason = 'basal_unavailable'

export interface StoredClassification {
  /** The text and receivedAt (ISO 8601) the record was first saved with. */
  text: string
  receivedAt: string
  classification: Classification | null
  reason: string | null
}

/** What the row currently says about routing; all null until the ticket has been routed. */
export interface StoredRouting {
  route: string | null
  priority: string | null
  threshold: number | null
}

export interface Db {
  /**
   * Inserts the ticket with its classification (classified_at is set only when there is one). Does nothing if the id
   * already exists (the first write wins). Resolves to whether a row was inserted.
   */
  saveClassification(
    id: string,
    text: string,
    receivedAt: string,
    classification: Classification | null,
    reason: UnavailableReason | null,
  ): Promise<boolean>
  findClassification(id: string): Promise<StoredClassification | null>
  /** The stored routing of the id, or null when there is no row for it. */
  findRouting(id: string): Promise<StoredRouting | null>
  /**
   * Overwrites the routing of an existing row and stamps routed_at. Call it only after the message for this routing
   * has been published: a crash in between then costs a duplicate downstream, never a lost routing.
   */
  saveRouting(id: string, routing: Routing, threshold: number): Promise<void>
  /**
   * Records only the threshold the (unchanged) routing was recomputed under. routed_at stays as it is, so it keeps
   * meaning "when the ticket was last published to a team topic".
   */
  saveThreshold(id: string, threshold: number): Promise<void>
}

/** The part of pg.Pool that Db uses, so tests can pass a fake. */
export interface Queryable {
  query(text: string, values: unknown[]): Promise<{ rows: unknown[]; rowCount?: number | null }>
}

export function createPool(databaseUrl: string): pg.Pool {
  // A non-responding database fails the call instead of hanging it: services exit and compose restarts them, and the
  // API answers 503.
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5000,
    // Slightly above statement_timeout: the server cancels the statement cleanly first, the client timer is the backstop.
    query_timeout: 12000,
    statement_timeout: 10000,
    keepAlive: true,
    // With keepAlive pg otherwise passes 0, which leaves the OS default (hours) before the first probe.
    keepAliveInitialDelayMillis: 10000,
  })
  // An idle client that loses its connection emits 'error' on the pool; unhandled, that would crash the process
  // with the driver's message. The next query fails and the caller decides what to do.
  pool.on('error', (error) => {
    console.error(JSON.stringify({ level: 'error', event: 'pg idle client error', errorName: error.name }))
  })
  return pool
}

// The row was read a moment ago and nothing deletes rows, so an UPDATE that touched none is an inconsistency:
// fail loudly (the caller does not commit and exits) instead of reporting a routing that was never stored.
function requireOneRow(rowCount: number | null | undefined, id: string): void {
  if (rowCount !== 1) throw new Error(`expected to update exactly one feedback row for id ${id}, updated ${String(rowCount)}`)
}

// Parameterized queries only: ticket text is customer input.
export function createDb(pool: Queryable): Db {
  return {
    async saveClassification(id, text, receivedAt, classification, reason) {
      const { rows } = await pool.query(
        `INSERT INTO feedback (id, text, received_at, classified_at, category, category_confidence, complete, classification, reason)
         VALUES ($1, $2, $3, CASE WHEN $7::jsonb IS NULL THEN NULL ELSE now() END, $4, $5, $6, $7::jsonb, $8)
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [
          id,
          text,
          receivedAt,
          classification?.category ?? null,
          classification?.categoryConfidence ?? null,
          classification?.complete ?? null,
          classification === null ? null : JSON.stringify(classification),
          reason,
        ],
      )
      return rows.length > 0
    },
    async findClassification(id) {
      const { rows } = await pool.query('SELECT text, received_at, classification, reason FROM feedback WHERE id = $1', [id])
      const row = rows[0] as
        | { text: string; received_at: Date; classification: Classification | null; reason: string | null }
        | undefined
      if (row === undefined) return null
      return {
        text: row.text,
        receivedAt: row.received_at.toISOString(),
        classification: row.classification,
        reason: row.reason,
      }
    },
    async findRouting(id) {
      const { rows } = await pool.query('SELECT route, priority, threshold FROM feedback WHERE id = $1', [id])
      const row = rows[0] as StoredRouting | undefined
      return row === undefined ? null : { route: row.route, priority: row.priority, threshold: row.threshold }
    },
    async saveRouting(id, routing, threshold) {
      const result = await pool.query(
        `UPDATE feedback
         SET route = $2::text, priority = $3::text, threshold = $4::float8, routed_at = now()
         WHERE id = $1`,
        [id, routing.route, routing.priority, threshold],
      )
      requireOneRow(result.rowCount, id)
    },
    async saveThreshold(id, threshold) {
      const result = await pool.query('UPDATE feedback SET threshold = $2::float8 WHERE id = $1', [id, threshold])
      requireOneRow(result.rowCount, id)
    },
  }
}

/**
 * Every id with its stored classification, for the accuracy report. Selects only these two columns: the ticket text
 * is customer input and the report has no use for it.
 */
export async function listClassifications(pool: Queryable): Promise<{ id: string; classification: Classification | null }[]> {
  const { rows } = await pool.query('SELECT id, classification FROM feedback ORDER BY id', [])
  return rows as { id: string; classification: Classification | null }[]
}

interface TicketRecord {
  id: string
  text: string
  received_at: Date
  category: TicketRow['category']
  category_confidence: number | null
  classification: Classification | null
  reason: string | null
  route: string | null
  priority: TicketRow['priority']
}

// Shortcut: demo scale. A fixed cap stands in for pagination; beyond 500 tickets the oldest ones drop off.
const TICKET_LIMIT = 500

/**
 * The ticket view: the 500 newest tickets, shown routed first, high before normal priority, oldest first within
 * each; tickets the router has not handled yet come last. humanReviewOnly keeps only tickets routed to a person.
 */
export async function listTickets(pool: Queryable, opts: { humanReviewOnly: boolean }): Promise<TicketRow[]> {
  const { rows } = await pool.query(
    `SELECT * FROM (
       SELECT id, text, received_at, category, category_confidence, classification, reason, route, priority
       FROM feedback
       WHERE ($1::boolean = false OR route = 'human-review')
       ORDER BY received_at DESC, id DESC
       LIMIT ${String(TICKET_LIMIT)}
     ) newest
     ORDER BY (route IS NULL), (priority = 'high') DESC, received_at ASC, id`,
    [opts.humanReviewOnly],
  )
  return (rows as TicketRecord[]).map((row) => ({
    id: row.id,
    text: row.text,
    receivedAt: row.received_at.toISOString(),
    category: row.category,
    categoryConfidence: row.category_confidence,
    route: row.route,
    priority: row.priority,
    frustration: frustrationOf(row.classification),
    reason: row.reason,
  }))
}

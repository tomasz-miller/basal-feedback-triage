import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify'
import { cleanString } from '../messages.js'
import type { TicketRow } from '../tickets.js'

export interface AppDeps {
  publish: (topic: string, key: string, value: unknown) => Promise<void>
  tickets: (opts: { humanReviewOnly: boolean }) => Promise<TicketRow[]>
}

interface FeedbackBody {
  id: string
  text: string
}

const feedbackSchema = {
  body: {
    type: 'object',
    required: ['id', 'text'],
    additionalProperties: false,
    properties: {
      id: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[A-Za-z0-9._-]+$' },
      text: { type: 'string', minLength: 1, maxLength: 5000 },
    },
  },
} as const

// Fastify's AJV does not coerce types here (see buildApp), so the boolean arrives as one of two strings.
const ticketsSchema = {
  querystring: {
    type: 'object',
    additionalProperties: false,
    properties: { humanReview: { type: 'string', enum: ['true', 'false'] } },
  },
} as const

/**
 * The page and its Content-Security-Policy. Line endings are normalised to LF first: browsers hash inline script
 * and style text with LF, so a CRLF checkout would otherwise produce a hash that blocks the page's own script.
 */
export function preparePage(source: string): { html: string; csp: string } {
  const html = source.replace(/\r\n?/g, '\n')
  const hashOf = (tag: 'script' | 'style'): string => {
    const content = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(html)?.[1]
    if (content === undefined) throw new Error(`page.html has no inline <${tag}>`)
    return `'sha256-${createHash('sha256').update(content).digest('base64')}'`
  }
  // Only the page's own inline script and style may run (allowed by hash), and it may only fetch from its own origin.
  const csp = [
    "default-src 'none'",
    `script-src ${hashOf('script')}`,
    `style-src ${hashOf('style')}`,
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ')
  return { html, csp }
}

// page.html sits next to this file in src/ and, copied by `npm run build`, in dist/.
function loadPage(): { html: string; csp: string } {
  return preparePage(readFileSync(new URL('./page.html', import.meta.url), 'utf8'))
}

export interface AppOptions {
  logger?: FastifyServerOptions['logger']
  /** Accepted Host header values (lower case, with port). Required: with no list nothing could be served safely. */
  allowedHosts: string[]
}

export function buildApp(deps: AppDeps, options: AppOptions): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? true,
    // Fastify's AJV defaults strip unknown properties (removeAdditional) and coerce types (a number becomes a
    // string), so both are turned off to make additionalProperties: false and type: 'string' reject the body.
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  })

  // DNS rebinding: a page on another domain that re-points its name at this machine can make the browser send
  // requests here with that domain as Host. Rejecting every unlisted Host keeps its script from reading the tickets
  // or posting feedback. Runs before routing and validation, so nothing is echoed and no work is done.
  const allowedHosts = new Set(options.allowedHosts.map((host) => host.toLowerCase()))
  app.addHook('onRequest', async (request, reply) => {
    if (!allowedHosts.has((request.headers.host ?? '').toLowerCase())) {
      return reply.code(403).send({ error: 'forbidden host' })
    }
  })

  app.post<{ Body: FeedbackBody }>('/feedback', { schema: feedbackSchema }, async (request, reply) => {
    const { id, text } = request.body
    // The schema cannot express these: NUL cannot be stored, and a lone surrogate would be stored as U+FFFD, so the
    // pipeline would reject or alter a ticket the client was told was accepted. The text is not echoed.
    if (!cleanString(text)) return reply.code(400).send({ error: 'text must not contain NUL or unpaired surrogates' })
    try {
      await deps.publish('feedback.received', id, { id, text, receivedAt: new Date().toISOString() })
    } catch (error) {
      // Log the error type only: broker errors can embed the message payload (customer text).
      request.log.error({ errorName: error instanceof Error ? error.name : typeof error }, 'publish failed')
      return reply.code(503).send({ error: 'queue unavailable' })
    }
    return reply.code(202).send({ id })
  })

  app.get<{ Querystring: { humanReview?: 'true' | 'false' } }>(
    '/tickets',
    { schema: ticketsSchema },
    async (request, reply) => {
      try {
        const rows = await deps.tickets({ humanReviewOnly: request.query.humanReview === 'true' })
        return await reply.header('cache-control', 'no-store').send(rows)
      } catch (error) {
        // Log the error type only: driver errors can embed the query or connection details.
        request.log.error({ errorName: error instanceof Error ? error.name : typeof error }, 'listing tickets failed')
        return reply.code(503).send({ error: 'tickets unavailable' })
      }
    },
  )

  const page = loadPage()
  app.get('/', async (_request, reply) => {
    return reply
      .header('content-security-policy', page.csp)
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'no-store')
      .type('text/html; charset=utf-8')
      .send(page.html)
  })

  return app
}

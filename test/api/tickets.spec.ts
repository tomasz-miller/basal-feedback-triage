import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { connect } from 'node:net'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp, preparePage } from '../../src/api/app.js'
import type { TicketRow } from '../../src/tickets.js'

const ALLOWED_HOSTS = ['localhost:3000', '127.0.0.1:3000']
const headers = { host: 'localhost:3000' }

type Tickets = (opts: { humanReviewOnly: boolean }) => Promise<TicketRow[]>

const row: TicketRow = {
  id: 't-1',
  text: 'The vase arrived broken.',
  receivedAt: '2026-01-01T00:00:00.000Z',
  category: 'damaged',
  categoryConfidence: 0.95,
  route: 'orders.damaged',
  priority: 'high',
  frustration: 'angry',
  reason: null,
}

describe('GET /tickets', () => {
  let tickets: ReturnType<typeof vi.fn<Tickets>>
  let app: FastifyInstance

  beforeEach(() => {
    tickets = vi.fn<Tickets>().mockResolvedValue([row])
    app = buildApp({ publish: () => Promise.resolve(), tickets }, { logger: false, allowedHosts: ALLOWED_HOSTS })
  })

  afterEach(async () => {
    await app.close()
  })

  it('returns the rows of the tickets dependency as JSON', async () => {
    const response = await app.inject({ method: 'GET', url: '/tickets', headers })

    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toMatch(/^application\/json/)
    expect(response.json()).toEqual([row])
    expect(tickets).toHaveBeenCalledWith({ humanReviewOnly: false })
  })

  it('does not let a client or proxy cache the list', async () => {
    const response = await app.inject({ method: 'GET', url: '/tickets', headers })
    expect(response.headers['cache-control']).toBe('no-store')
  })

  it.each([
    ['?humanReview=true', true],
    ['?humanReview=false', false],
    ['', false],
  ])('passes humanReviewOnly for "%s"', async (query, expected) => {
    const response = await app.inject({ method: 'GET', url: `/tickets${query}`, headers })

    expect(response.statusCode).toBe(200)
    expect(tickets).toHaveBeenCalledWith({ humanReviewOnly: expected })
  })

  it.each([
    ['a non-boolean humanReview', '?humanReview=yes'],
    ['an empty humanReview', '?humanReview='],
    ['an unknown query parameter', '?limit=5'],
  ])('rejects %s with 400 and does not query', async (_name, query) => {
    const response = await app.inject({ method: 'GET', url: `/tickets${query}`, headers })

    expect(response.statusCode).toBe(400)
    expect(tickets).not.toHaveBeenCalled()
  })

  it('answers 503 without leaking the error when the store fails', async () => {
    tickets.mockRejectedValue(new Error('connect ECONNREFUSED postgres://user:secret@db'))

    const response = await app.inject({ method: 'GET', url: '/tickets', headers })

    expect(response.statusCode).toBe(503)
    expect(response.json()).toEqual({ error: 'tickets unavailable' })
    expect(response.body).not.toContain('secret')
  })
})

describe('GET /', () => {
  let app: FastifyInstance

  beforeEach(() => {
    app = buildApp({ publish: () => Promise.resolve(), tickets: () => Promise.resolve([]) }, { logger: false, allowedHosts: ALLOWED_HOSTS })
  })

  afterEach(async () => {
    await app.close()
  })

  it('serves the page as HTML that polls /tickets', async () => {
    const response = await app.inject({ method: 'GET', url: '/', headers })

    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toMatch(/^text\/html/)
    expect(response.body).toContain("fetch('/tickets")
  })

  it('sets nosniff and a CSP that allows only the page own inline script and style, by hash', async () => {
    const response = await app.inject({ method: 'GET', url: '/', headers })
    const hash = (content: string) => `'sha256-${createHash('sha256').update(content).digest('base64')}'`
    const script = /<script>([\s\S]*?)<\/script>/.exec(response.body)?.[1]
    const style = /<style>([\s\S]*?)<\/style>/.exec(response.body)?.[1]

    expect(response.headers['x-content-type-options']).toBe('nosniff')
    expect(script).toBeDefined()
    expect(style).toBeDefined()
    const csp = response.headers['content-security-policy'] as string
    const directives = new Map<string, string[]>()
    for (const directive of csp.split(';')) {
      const [name = '', ...values] = directive.trim().split(' ')
      directives.set(name, values)
    }
    expect(directives.get('default-src')).toEqual(["'none'"])
    expect(directives.get('script-src')).toEqual([hash(script ?? '')])
    expect(directives.get('style-src')).toEqual([hash(style ?? '')])
    expect(directives.get('connect-src')).toEqual(["'self'"])
    expect(directives.get('frame-ancestors')).toEqual(["'none'"])
    expect(csp).not.toContain('unsafe-inline')
  })

  it('does not reference any external resource', async () => {
    const response = await app.inject({ method: 'GET', url: '/', headers })
    expect(response.body).not.toMatch(/(?:src|href)\s*=\s*["']?(?:https?:)?\/\//i)
    expect(response.body).not.toMatch(/https?:\/\//i)
  })
})

describe('page.html source', () => {
  const source = readFileSync(new URL('../../src/api/page.html', import.meta.url), 'utf8')

  it.each(['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function'])(
    'never uses %s, so ticket text cannot become markup',
    (api) => {
      expect(source).not.toContain(api)
    },
  )

  it('inserts values through textContent', () => {
    expect(source).toContain('textContent')
  })

  it('shows a legend that explains the red rows and the routes', () => {
    const legend = /<p class="legend">([\s\S]*?)<\/p>/.exec(source)?.[1]
    expect(legend).toBeDefined()
    expect(legend).toContain('class="swatch"')
    expect(legend).toContain('high priority')
    expect(legend).toContain('human-review')
    expect(legend).not.toMatch(/style\s*=/)
  })
})

describe('page preparation', () => {
  const source = readFileSync(new URL('../../src/api/page.html', import.meta.url), 'utf8')
  const hash = (content: string) => `'sha256-${createHash('sha256').update(content).digest('base64')}'`

  it('normalises CRLF so the CSP hash matches what a browser hashes (LF)', () => {
    const crlf = source.replace(/\r?\n/g, '\r\n')
    expect(crlf).toContain('\r\n')

    const { html, csp } = preparePage(crlf)

    expect(html).not.toContain('\r')
    const script = /<script>([\s\S]*?)<\/script>/.exec(source.replace(/\r\n/g, '\n'))?.[1] ?? ''
    expect(csp).toContain(`script-src ${hash(script)}`)
    expect(csp).toBe(preparePage(source).csp)
  })

  it('fails loudly when the inline script or style is missing', () => {
    expect(() => preparePage('<html></html>')).toThrow(/inline <script>/)
  })

  it('builds no class name from ticket data', () => {
    expect(source).not.toMatch(/className\s*=[^\n]*\+/)
    expect(source).not.toContain("'priority-' +")
    expect(source).toContain("'priority-high'")
  })
})

describe('Host allowlist (DNS rebinding)', () => {
  let app: FastifyInstance
  let publish: ReturnType<typeof vi.fn<(topic: string, key: string, value: unknown) => Promise<void>>>
  let tickets: ReturnType<typeof vi.fn<Tickets>>

  beforeEach(() => {
    publish = vi.fn<(topic: string, key: string, value: unknown) => Promise<void>>().mockResolvedValue(undefined)
    tickets = vi.fn<Tickets>().mockResolvedValue([])
    app = buildApp({ publish, tickets }, { logger: false, allowedHosts: ALLOWED_HOSTS })
  })

  afterEach(async () => {
    await app.close()
  })

  const requests = [
    ['GET /', { method: 'GET', url: '/' }],
    ['GET /tickets', { method: 'GET', url: '/tickets' }],
    ['POST /feedback', { method: 'POST', url: '/feedback', payload: { id: 't-1', text: 'hi' } }],
  ] as const

  it.each(ALLOWED_HOSTS.flatMap((host) => requests.map(([name, request]) => [name, host, request] as const)))(
    'lets %s through for Host %s',
    async (_name, host, request) => {
      const response = await app.inject({ ...request, headers: { host } })
      expect(response.statusCode).toBeLessThan(300)
    },
  )

  it('matches the Host header case-insensitively', async () => {
    const response = await app.inject({ method: 'GET', url: '/tickets', headers: { host: 'LocalHost:3000' } })
    expect(response.statusCode).toBe(200)
  })

  it.each(['evil.example:3000', 'localhost:3000.evil.example', 'localhost', 'localhost:3001', 'evil.example:3000, localhost:3000'])(
    'rejects Host "%s" on every route with 403 and does no work',
    async (host) => {
      for (const [, request] of requests) {
        const response = await app.inject({ ...request, headers: { host } })
        expect(response.statusCode).toBe(403)
        expect(response.json()).toEqual({ error: 'forbidden host' })
        expect(response.body).not.toContain('evil')
      }
      expect(tickets).not.toHaveBeenCalled()
      expect(publish).not.toHaveBeenCalled()
    },
  )

  it('rejects an unknown path with a foreign Host too (no route probing)', async () => {
    const response = await app.inject({ method: 'GET', url: '/nope', headers: { host: 'evil.example:3000' } })
    expect(response.statusCode).toBe(403)
  })

  it('rejects an HTTP/1.0 request that has no Host header', async () => {
    await app.listen({ host: '127.0.0.1', port: 0 })
    const address = app.server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => socket.write('GET /tickets HTTP/1.0\r\n\r\n'))
      let data = ''
      socket.on('data', (chunk) => (data += String(chunk)))
      socket.on('end', () => resolve(data))
      socket.on('error', reject)
    })

    expect(raw).toMatch(/^HTTP\/1\.1 403/)
    expect(raw).toContain('{"error":"forbidden host"}')
    expect(tickets).not.toHaveBeenCalled()
  })
})

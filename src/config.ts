export type BasalMode = 'live' | 'mock'

export interface Config {
  kafkaBrokers: string[]
  databaseUrl: string
  basalMode: BasalMode
  lmStudioUrl: string
  basalMockDelay: 'truthful' | number
  threshold: number
  routerGroup: string
  maxWaitMs: number
  basalCallTimeoutMs: number
  /** Host header values the api serves; any other Host is rejected (DNS rebinding protection). */
  allowedHosts: string[]
}

type Env = Record<string, string | undefined>

// Matches the dev database of docker-compose.yml published on the host.
const DEFAULT_DATABASE_URL = 'postgres://feedback:feedback@localhost:5432/feedback'

function read(env: Env, name: string): string | undefined {
  const value = env[name]?.trim()
  return value === undefined || value === '' ? undefined : value
}

function fail(name: string, expected: string, value: string): never {
  throw new Error(`${name} must be ${expected}, got "${value}"`)
}

// Plain decimal notation only: rejects NaN, Infinity, exponents, hex and trailing garbage.
function parseDecimal(name: string, value: string, expected: string): number {
  if (!/^(\d+(\.\d+)?|\.\d+)$/.test(value)) fail(name, expected, value)
  return Number(value)
}

// Node timers fire after 1 ms when given a larger delay (2^31 - 1 ms is the limit).
const MAX_TIMER_MS = 2147483647

function integerVar(env: Env, name: string, fallback: number, minimum: 0 | 1, expectedOverride?: string): number {
  const raw = read(env, name)
  if (raw === undefined) return fallback
  const expected =
    expectedOverride ?? `${minimum === 1 ? 'a positive' : 'a non-negative'} integer up to ${MAX_TIMER_MS}`
  if (!/^\d+$/.test(raw)) fail(name, expected, raw)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < minimum || value > MAX_TIMER_MS) fail(name, expected, raw)
  return value
}

function thresholdVar(env: Env): number {
  const raw = read(env, 'THRESHOLD')
  if (raw === undefined) return 0.9
  const value = parseDecimal('THRESHOLD', raw, 'a number in (0, 1]')
  if (value <= 0 || value > 1) fail('THRESHOLD', 'a number in (0, 1]', raw)
  return value
}

function basalModeVar(env: Env): BasalMode {
  const raw = read(env, 'BASAL_MODE')
  if (raw === undefined) return 'live'
  if (raw !== 'live' && raw !== 'mock') fail('BASAL_MODE', '"live" or "mock"', raw)
  return raw
}

function mockDelayVar(env: Env): 'truthful' | number {
  const raw = read(env, 'BASAL_MOCK_DELAY')
  if (raw === undefined) return 120
  if (raw === 'truthful') return raw
  return integerVar(env, 'BASAL_MOCK_DELAY', 120, 0, `'truthful' or a non-negative integer up to ${MAX_TIMER_MS}`)
}

function isHostPort(entry: string): boolean {
  const match = /^[^\s:,]+:(\d+)$/.exec(entry)
  if (match?.[1] === undefined) return false
  const port = Number(match[1])
  return port >= 1 && port <= 65535
}

function brokersVar(env: Env): string[] {
  const raw = read(env, 'KAFKA_BROKERS')
  if (raw === undefined) return ['localhost:19092']
  const brokers = raw
    .split(',')
    .map((broker) => broker.trim())
    .filter((broker) => broker !== '')
  if (brokers.length === 0 || !brokers.every(isHostPort)) {
    fail('KAFKA_BROKERS', 'a comma-separated list of host:port (port 1-65535)', raw)
  }
  return brokers
}

// A hostname (or bracketed IPv6 literal) with an optional port. Wildcards are not allowed: the list is the defence.
const HOST_ENTRY = /^(?:[a-z0-9._-]+|\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/

function allowedHostsVar(env: Env): string[] {
  const raw = read(env, 'ALLOWED_HOSTS')
  if (raw === undefined) return ['localhost:3000', '127.0.0.1:3000']
  const hosts = raw.split(',').map((host) => host.trim().toLowerCase())
  const valid = hosts.every((host) => {
    const match = HOST_ENTRY.exec(host)
    if (match === null) return false
    const port = match[1]
    return port === undefined || (Number(port) >= 1 && Number(port) <= 65535)
  })
  if (!valid) fail('ALLOWED_HOSTS', 'a comma-separated list of host[:port] values (port 1-65535)', raw)
  return hosts
}

export function loadConfig(env: Env = process.env): Config {
  return {
    kafkaBrokers: brokersVar(env),
    databaseUrl: read(env, 'DATABASE_URL') ?? DEFAULT_DATABASE_URL,
    basalMode: basalModeVar(env),
    lmStudioUrl: read(env, 'LMSTUDIO_URL') ?? 'http://localhost:1234',
    basalMockDelay: mockDelayVar(env),
    threshold: thresholdVar(env),
    routerGroup: read(env, 'ROUTER_GROUP') ?? 'router',
    maxWaitMs: integerVar(env, 'MAX_WAIT_MS', 900000, 1),
    basalCallTimeoutMs: integerVar(env, 'BASAL_CALL_TIMEOUT_MS', 30000, 1),
    allowedHosts: allowedHostsVar(env),
  }
}

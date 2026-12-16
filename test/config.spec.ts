import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'

describe('loadConfig defaults', () => {
  it('returns the documented defaults for an empty environment', () => {
    expect(loadConfig({})).toEqual({
      kafkaBrokers: ['localhost:19092'],
      databaseUrl: 'postgres://feedback:feedback@localhost:5432/feedback',
      basalMode: 'live',
      lmStudioUrl: 'http://localhost:1234',
      basalMockDelay: 120,
      threshold: 0.9,
      routerGroup: 'router',
      maxWaitMs: 900000,
      basalCallTimeoutMs: 30000,
      allowedHosts: ['localhost:3000', '127.0.0.1:3000'],
    })
  })

  it.each([
    ['KAFKA_BROKERS', 'kafkaBrokers', ['localhost:19092']],
    ['DATABASE_URL', 'databaseUrl', 'postgres://feedback:feedback@localhost:5432/feedback'],
    ['BASAL_MODE', 'basalMode', 'live'],
    ['LMSTUDIO_URL', 'lmStudioUrl', 'http://localhost:1234'],
    ['BASAL_MOCK_DELAY', 'basalMockDelay', 120],
    ['THRESHOLD', 'threshold', 0.9],
    ['ROUTER_GROUP', 'routerGroup', 'router'],
    ['MAX_WAIT_MS', 'maxWaitMs', 900000],
    ['BASAL_CALL_TIMEOUT_MS', 'basalCallTimeoutMs', 30000],
    ['ALLOWED_HOSTS', 'allowedHosts', ['localhost:3000', '127.0.0.1:3000']],
  ] as const)('treats empty and whitespace-only %s as unset', (name, field, expected) => {
    expect(loadConfig({ [name]: '' })[field]).toEqual(expected)
    expect(loadConfig({ [name]: '   ' })[field]).toEqual(expected)
  })
})

describe('loadConfig overrides', () => {
  it('reads every variable', () => {
    const config = loadConfig({
      KAFKA_BROKERS: 'a:9092, b:9092',
      DATABASE_URL: 'postgres://u:p@db:5432/x',
      BASAL_MODE: 'mock',
      LMSTUDIO_URL: 'http://host.docker.internal:1234',
      BASAL_MOCK_DELAY: 'truthful',
      THRESHOLD: '0.5',
      ROUTER_GROUP: 'g',
      MAX_WAIT_MS: '1000',
      BASAL_CALL_TIMEOUT_MS: '2000',
      ALLOWED_HOSTS: 'Demo.Local:3000, [::1]:3000, localhost',
    })
    expect(config).toEqual({
      kafkaBrokers: ['a:9092', 'b:9092'],
      databaseUrl: 'postgres://u:p@db:5432/x',
      basalMode: 'mock',
      lmStudioUrl: 'http://host.docker.internal:1234',
      basalMockDelay: 'truthful',
      threshold: 0.5,
      routerGroup: 'g',
      maxWaitMs: 1000,
      basalCallTimeoutMs: 2000,
      allowedHosts: ['demo.local:3000', '[::1]:3000', 'localhost'],
    })
  })

  it('accepts THRESHOLD = 1 and BASAL_MOCK_DELAY = 0', () => {
    expect(loadConfig({ THRESHOLD: '1' }).threshold).toBe(1)
    expect(loadConfig({ BASAL_MOCK_DELAY: '0' }).basalMockDelay).toBe(0)
  })
})

describe('loadConfig validation', () => {
  it.each(['1.5', '0', '-0.1', 'abc', 'NaN', '0.9x', 'Infinity'])('rejects THRESHOLD=%s', (value) => {
    expect(() => loadConfig({ THRESHOLD: value })).toThrow(/THRESHOLD/)
  })

  it('rejects an unknown BASAL_MODE', () => {
    expect(() => loadConfig({ BASAL_MODE: 'foo' })).toThrow(/BASAL_MODE/)
  })

  it.each(['fast', '-1', '1.5', '12ms', 'NaN', '2147483648'])('rejects BASAL_MOCK_DELAY=%s', (value) => {
    expect(() => loadConfig({ BASAL_MOCK_DELAY: value })).toThrow(/BASAL_MOCK_DELAY/)
  })

  it('names the accepted BASAL_MOCK_DELAY values in the error', () => {
    expect(() => loadConfig({ BASAL_MOCK_DELAY: 'fast' })).toThrow(/truthful/)
  })

  it('accepts the largest timer-safe values', () => {
    const config = loadConfig({
      BASAL_MOCK_DELAY: '2147483647',
      MAX_WAIT_MS: '2147483647',
      BASAL_CALL_TIMEOUT_MS: '2147483647',
    })
    expect(config.basalMockDelay).toBe(2147483647)
    expect(config.maxWaitMs).toBe(2147483647)
    expect(config.basalCallTimeoutMs).toBe(2147483647)
  })

  it.each(['MAX_WAIT_MS', 'BASAL_CALL_TIMEOUT_MS'])('rejects %s above the Node timer limit', (name) => {
    expect(() => loadConfig({ [name]: '2147483648' })).toThrow(new RegExp(name))
  })

  it.each(['MAX_WAIT_MS', 'BASAL_CALL_TIMEOUT_MS'])('requires %s to be a positive integer', (name) => {
    for (const value of ['0', '-5', '1.5', 'abc', '1e3', 'NaN']) {
      expect(() => loadConfig({ [name]: value })).toThrow(new RegExp(name))
    }
  })

  it('rejects an empty KAFKA_BROKERS list', () => {
    expect(() => loadConfig({ KAFKA_BROKERS: ' , ' })).toThrow(/KAFKA_BROKERS/)
  })

  it.each(['foo', 'foo:', ':9092', 'foo:abc', 'foo:0', 'foo:65536', 'foo:1.5', 'a:9092,foo', 'a b:9092'])(
    'rejects KAFKA_BROKERS=%s',
    (value) => {
      expect(() => loadConfig({ KAFKA_BROKERS: value })).toThrow(/KAFKA_BROKERS/)
    },
  )

  it('accepts ports 1 and 65535', () => {
    expect(loadConfig({ KAFKA_BROKERS: 'a:1,b:65535' }).kafkaBrokers).toEqual(['a:1', 'b:65535'])
  })

  it('throws Error instances', () => {
    expect(() => loadConfig({ BASAL_MODE: 'foo' })).toThrow(Error)
  })
})

describe('loadConfig ALLOWED_HOSTS validation', () => {
  it.each(['*', 'evil.example/path', 'a b:3000', 'host:0', 'host:65536', 'host:', ',', 'http://localhost:3000', 'a:3000,,b:3000'])(
    'rejects "%s"',
    (value) => {
      expect(() => loadConfig({ ALLOWED_HOSTS: value })).toThrow(/ALLOWED_HOSTS/)
    },
  )
})

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ChatMessage } from '../../src/basal/types.js'
import { promptKey } from '../../src/basal/transport/hash.js'
import { assertHasRecordings, loadRecordingsFile, MockTransport, NotRecordedError, type Recordings } from '../../src/basal/transport/mock.js'

const recorded: ChatMessage[] = [
  { role: 'system', content: 'sys' },
  { role: 'user', content: 'recorded prompt' },
]
const top = [
  { token: 'A', logprob: -0.1 },
  { token: 'B', logprob: -2.5 },
]
const pack: Recordings = {
  schema: 2,
  profile: 'test',
  model: 'test-model',
  recordedAt: null,
  entries: { [promptKey(recorded)]: { top, promptTokens: 7, latencyMs: 1 } },
}

describe('loadRecordingsFile', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mock-file-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('replays the recorded top-logprobs for a known prompt', async () => {
    const file = join(dir, 'pack.json')
    await writeFile(file, JSON.stringify(pack))
    const transport = new MockTransport(loadRecordingsFile(file), 0)
    const res = await transport.nextToken(recorded)
    expect(res.top).toEqual(top)
    expect(res.promptTokens).toBe(7)
    expect(await transport.model()).toBe('test-model')
  })

  it('throws a plain Error naming the path for malformed JSON', async () => {
    const file = join(dir, 'broken.json')
    await writeFile(file, '{ not json')
    const err = await loadRecordingsFile(file)().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(TypeError)
    expect((err as Error).message).toContain(file)
  })

  it.each([
    ['null', 'null'],
    ['an array of packs', JSON.stringify([pack])],
    ['a wrong schema', JSON.stringify({ ...pack, schema: 1 })],
    ['missing entries', JSON.stringify({ schema: 2, profile: 'test', model: 'm', recordedAt: null })],
    ['entries that is not an object', JSON.stringify({ ...pack, entries: 'x' })],
  ])('rejects a wrong shape (%s) with a plain Error naming the path', async (_name, content) => {
    const file = join(dir, 'wrong.json')
    await writeFile(file, content)
    const err = await loadRecordingsFile(file)().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(TypeError)
    expect((err as Error).message).toContain(file)
  })

  it('rethrows read errors other than a missing file', async () => {
    const err = await loadRecordingsFile(dir)().catch((e: unknown) => e)
    expect((err as NodeJS.ErrnoException).code).toBe('EISDIR')
  })

  it('throws NotRecordedError for a prompt that is not in the file', async () => {
    const file = join(dir, 'pack.json')
    await writeFile(file, JSON.stringify(pack))
    const transport = new MockTransport(loadRecordingsFile(file), 0)
    await expect(transport.nextToken([{ role: 'user', content: 'something else' }])).rejects.toThrow(NotRecordedError)
  })

  it('treats a missing file as an empty list of recordings', async () => {
    const loader = loadRecordingsFile(join(dir, 'does-not-exist.json'))
    expect(await loader()).toEqual([])
  })
})

describe('assertHasRecordings', () => {
  it('passes when at least one entry is recorded', () => {
    expect(() => assertHasRecordings([pack], 'fixtures/recordings.json')).not.toThrow()
  })

  it('throws for no packs (a missing file) and names the path', () => {
    expect(() => assertHasRecordings([], 'fixtures/recordings.json')).toThrow(/fixtures\/recordings\.json.*no entries/)
  })

  it('throws for a pack with zero entries', () => {
    expect(() => assertHasRecordings([{ ...pack, entries: {} }], 'x.json')).toThrow(/no entries/)
  })
})

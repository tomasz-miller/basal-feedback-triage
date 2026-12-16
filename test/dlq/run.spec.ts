import { describe, expect, it, vi, type Mock } from 'vitest'
import {
  formatSummary,
  IdleTimeoutError,
  pendingPartitions,
  RangeEndedError,
  reprocess,
  type DlqRecord,
  type ReprocessDeps,
} from '../../src/dlq/run.js'

const NOW = Date.parse('2026-11-18T12:00:00.000Z')

const failed = (id: string, text = 'secret text'): string =>
  JSON.stringify({
    id,
    text,
    receivedAt: '2026-01-01T00:00:00.000Z',
    reason: 'classification_failed',
    error: 'LmStudioError: secret error detail',
  })
const conflict = (id: string): string =>
  JSON.stringify({ id, text: 'secret text', reason: 'id_conflict', error: 'secret error detail' })

interface FakeRecord {
  partition: number
  offset: bigint
  value: string
  commit: Mock<() => Promise<void>>
}
const rec = (partition: number, offset: number, value: string): FakeRecord => ({
  partition,
  offset: BigInt(offset),
  value,
  commit: vi.fn(() => Promise.resolve()),
})

async function* records(...items: DlqRecord[]): AsyncGenerator<DlqRecord> {
  for (const item of items) yield await Promise.resolve(item)
}

function makeDeps(overrides: Partial<ReprocessDeps> = {}) {
  const lines: string[] = []
  const publish = vi.fn<ReprocessDeps['publish']>(() => Promise.resolve())
  const deps: ReprocessDeps = {
    publish,
    print: (line) => lines.push(line),
    now: () => NOW,
    dryRun: false,
    batchSize: 50,
    idleTimeoutMs: 1000,
    ...overrides,
  }
  return { deps, lines, publish }
}

describe('pendingPartitions', () => {
  it('keeps only partitions with unread messages', () => {
    expect(pendingPartitions([5n, 3n, 0n], [0n, 0n, 0n], [-1n, 3n, -1n])).toEqual(new Map([[0, 5n]]))
  })

  it('starts from earliest when nothing is committed', () => {
    expect(pendingPartitions([10n], [4n], [-1n])).toEqual(new Map([[0, 10n]]))
  })

  it('is empty when the committed offset is below earliest and nothing is left to read', () => {
    expect(pendingPartitions([10n], [10n], [3n]).size).toBe(0)
  })

  it('starts from earliest when the committed offset fell below it', () => {
    expect(pendingPartitions([12n], [10n], [3n])).toEqual(new Map([[0, 12n]]))
  })

  it('is empty when everything is committed', () => {
    expect(pendingPartitions([10n], [4n], [10n]).size).toBe(0)
  })
})

describe('reprocess', () => {
  it('does not pull from the iterator when nothing is pending', async () => {
    const { deps } = makeDeps()
    const iterable: AsyncIterable<DlqRecord> = {
      [Symbol.asyncIterator]() {
        throw new Error('must not be iterated')
      },
    }
    await expect(reprocess(iterable, new Map(), deps)).resolves.toEqual({ sent: 0, skipped: {} })
  })

  it('republishes classification_failed, skips the rest and commits only the last record once', async () => {
    const { deps, publish, lines } = makeDeps()
    const items = [rec(0, 0, failed('a')), rec(0, 1, conflict('b')), rec(0, 2, failed('c'))]
    const summary = await reprocess(records(...items), new Map([[0, 3n]]), deps)

    expect(publish).toHaveBeenCalledTimes(2)
    expect(publish).toHaveBeenNthCalledWith(1, 'feedback.received', 'a', {
      id: 'a',
      text: 'secret text',
      receivedAt: '2026-01-01T00:00:00.000Z',
    })
    expect(publish).toHaveBeenNthCalledWith(2, 'feedback.received', 'c', expect.objectContaining({ id: 'c' }))
    expect(summary).toEqual({ sent: 2, skipped: { id_conflict: 1 } })
    expect(items[0]!.commit).not.toHaveBeenCalled()
    expect(items[1]!.commit).not.toHaveBeenCalled()
    expect(items[2]!.commit).toHaveBeenCalledTimes(1)
    expect(lines).toEqual([
      'sent a (offset 0, LmStudioError)',
      'skipped b id_conflict (offset 1)',
      'sent c (offset 2, LmStudioError)',
    ])
  })

  it('prints a dash for a null id and for a missing error name', async () => {
    const { deps, lines } = makeDeps()
    const items = [
      rec(0, 0, 'not json'),
      rec(0, 1, JSON.stringify({ id: 'x', text: 't', reason: 'classification_failed' })),
    ]
    await reprocess(records(...items), new Map([[0, 2n]]), deps)
    expect(lines).toEqual(['skipped - unreadable (offset 0)', 'sent x (offset 1, -)'])
  })

  it('commits after every full batch and at the end', async () => {
    const { deps } = makeDeps({ batchSize: 2 })
    const items = [0, 1, 2, 3, 4].map((o) => rec(0, o, failed(`m${o}`)))
    const order: number[] = []
    for (const item of items) item.commit.mockImplementation(() => {
        order.push(Number(item.offset))
        return Promise.resolve()
      })
    await reprocess(records(...items), new Map([[0, 5n]]), deps)
    expect(order).toEqual([1, 3, 4])
  })

  it('commits the last record of each partition at the end, sequentially', async () => {
    const { deps } = makeDeps()
    const items = [rec(0, 0, failed('a')), rec(1, 0, failed('b')), rec(0, 1, failed('c'))]
    let inFlight = 0
    let maxInFlight = 0
    for (const item of items) {
      item.commit.mockImplementation(async () => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await Promise.resolve()
        inFlight--
      })
    }
    await reprocess(records(...items), new Map([[0, 2n], [1, 1n]]), deps)
    expect(items[0]!.commit).not.toHaveBeenCalled()
    expect(items[1]!.commit).toHaveBeenCalledTimes(1)
    expect(items[2]!.commit).toHaveBeenCalledTimes(1)
    expect(maxInFlight).toBe(1)
  })

  it('ignores records past the end or from unknown partitions and stops reading when done', async () => {
    const { deps, publish, lines } = makeDeps()
    const inRange = [rec(0, 0, failed('a')), rec(0, 1, failed('b'))]
    const ignored = [rec(0, 2, failed('late')), rec(7, 0, failed('other'))]
    let pulled = 0
    async function* source(): AsyncGenerator<DlqRecord> {
      for (const item of [ignored[1]!, inRange[0]!, ignored[0]!, inRange[1]!, rec(0, 3, failed('never'))]) {
        pulled++
        yield await Promise.resolve(item)
      }
    }
    const summary = await reprocess(source(), new Map([[0, 2n]]), deps)
    expect(summary).toEqual({ sent: 2, skipped: {} })
    expect(publish).toHaveBeenCalledTimes(2)
    expect(lines).toHaveLength(2)
    for (const item of ignored) expect(item.commit).not.toHaveBeenCalled()
    expect(inRange[1]!.commit).toHaveBeenCalledTimes(1)
    expect(pulled).toBe(4)
  })

  it('never moves the committed offset backwards on a redelivered lower offset', async () => {
    const { deps } = makeDeps({ batchSize: 3 })
    const items = [rec(0, 0, failed('a')), rec(0, 2, failed('b')), rec(0, 1, failed('c')), rec(0, 3, failed('d')), rec(0, 4, failed('e'))]
    await reprocess(records(...items), new Map([[0, 5n]]), deps)
    expect(items[1]!.commit).toHaveBeenCalledTimes(1)
    expect(items[2]!.commit).not.toHaveBeenCalled()
    expect(items[4]!.commit).toHaveBeenCalledTimes(1)
  })

  it('rejects when the iterator ends before the range is complete and does not commit the open batch', async () => {
    const { deps } = makeDeps()
    const items = [rec(0, 0, failed('a')), rec(0, 1, failed('b'))]
    await expect(reprocess(records(...items), new Map([[0, 3n]]), deps)).rejects.toThrow(
      'ended before the end of the range',
    )
    for (const item of items) expect(item.commit).not.toHaveBeenCalled()
  })

  it('names the end-of-stream failure RangeEndedError', async () => {
    const { deps } = makeDeps()
    const error = await reprocess(records(rec(0, 0, failed('a'))), new Map([[0, 3n]]), deps).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RangeEndedError)
    expect((error as Error).name).toBe('RangeEndedError')
  })

  it('commits a skipped record that closes a batch', async () => {
    const { deps } = makeDeps({ batchSize: 2 })
    const items = [rec(0, 0, failed('a')), rec(0, 1, conflict('b'))]
    await expect(reprocess(records(...items), new Map([[0, 5n]]), deps)).rejects.toThrow()
    expect(items[0]!.commit).not.toHaveBeenCalled()
    expect(items[1]!.commit).toHaveBeenCalledTimes(1)
  })

  it('closes the iterator once the range is done', async () => {
    const { deps } = makeDeps()
    const gen = records(rec(0, 0, failed('a')), rec(0, 1, failed('b')))
    const ret = vi.spyOn(gen, 'return')
    await reprocess(gen, new Map([[0, 1n]]), deps)
    expect(ret).toHaveBeenCalledTimes(1)
  })

  it('does not publish or commit in dry-run', async () => {
    const { deps, publish, lines } = makeDeps({ dryRun: true })
    const items = [rec(0, 0, failed('a')), rec(0, 1, conflict('b'))]
    const summary = await reprocess(records(...items), new Map([[0, 2n]]), deps)
    expect(summary).toEqual({ sent: 1, skipped: { id_conflict: 1 } })
    expect(publish).not.toHaveBeenCalled()
    for (const item of items) expect(item.commit).not.toHaveBeenCalled()
    expect(lines).toEqual(['would send a (offset 0, LmStudioError)', 'skipped b id_conflict (offset 1)'])
  })

  it('rejects with the publish error and leaves the in-flight batch uncommitted', async () => {
    const { deps, publish } = makeDeps({ batchSize: 2 })
    const boom = new Error('kafka down')
    publish.mockImplementation((_t, key) => (key === 'm3' ? Promise.reject(boom) : Promise.resolve()))
    const items = [0, 1, 2, 3, 4].map((o) => rec(0, o, failed(`m${o}`)))
    await expect(reprocess(records(...items), new Map([[0, 5n]]), deps)).rejects.toBe(boom)
    expect(items[1]!.commit).toHaveBeenCalledTimes(1)
    for (const i of [0, 2, 3, 4]) expect(items[i]!.commit).not.toHaveBeenCalled()
  })

  it('fails when nothing arrives before the end of the range', async () => {
    const { deps } = makeDeps({ idleTimeoutMs: 20 })
    const ret = vi.fn(() => Promise.resolve({ done: true as const, value: undefined }))
    const stuck: AsyncIterable<DlqRecord> = {
      [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}), return: ret }),
    }
    await expect(reprocess(stuck, new Map([[0, 1n]]), deps)).rejects.toThrow('before the end of the range')
    expect(ret).toHaveBeenCalledTimes(1)
  })

  it('names the idle failure IdleTimeoutError', async () => {
    const { deps } = makeDeps({ idleTimeoutMs: 20 })
    const stuck: AsyncIterable<DlqRecord> = {
      [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }),
    }
    const error = await reprocess(stuck, new Map([[0, 1n]]), deps).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(IdleTimeoutError)
    expect((error as Error).name).toBe('IdleTimeoutError')
  })

  it('never prints ticket text or the error field', async () => {
    const { deps, lines } = makeDeps()
    const items = [rec(0, 0, failed('a')), rec(0, 1, conflict('b')), rec(0, 2, 'secret text')]
    await reprocess(records(...items), new Map([[0, 3n]]), deps)
    const output = lines.join('\n')
    expect(output).not.toContain('secret text')
    expect(output).not.toContain('secret error detail')
  })
})

describe('reprocess output ids', () => {
  const hostile = 'bad\nDone: 9 sent'

  it('prints an id with a newline as one JSON-escaped line (sent)', async () => {
    const { deps, lines } = makeDeps()
    await reprocess(records(rec(0, 0, failed(hostile))), new Map([[0, 1n]]), deps)
    expect(lines.filter((l) => l.startsWith('sent '))).toHaveLength(1)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('"bad\\nDone: 9 sent"')
    expect(lines[0]).not.toContain('\n')
  })

  it('prints an id with a newline as one JSON-escaped line (skipped)', async () => {
    const { deps, lines } = makeDeps()
    await reprocess(records(rec(0, 0, conflict(hostile))), new Map([[0, 1n]]), deps)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('"bad\\nDone: 9 sent"')
    expect(lines[0]).not.toContain('\n')
  })

  it('prints an id that matches the API pattern unchanged', async () => {
    const { deps, lines } = makeDeps()
    await reprocess(records(rec(0, 0, failed('e2e-1.x_y')), rec(0, 1, conflict('e2e-1.x_y'))), new Map([[0, 2n]]), deps)
    expect(lines[0]).toMatch(/^sent e2e-1\.x_y \(offset 0/)
    expect(lines[1]).toMatch(/^skipped e2e-1\.x_y id_conflict/)
  })
})

describe('formatSummary', () => {
  it('lists skip reasons alphabetically', () => {
    expect(formatSummary({ sent: 2, skipped: { unreadable: 2, id_conflict: 1 } }, false)).toBe(
      'Done: 2 sent, 3 skipped (id_conflict=1, unreadable=2)',
    )
  })

  it('words the dry run differently', () => {
    expect(formatSummary({ sent: 2, skipped: { id_conflict: 1 } }, true)).toBe(
      'Dry run: 2 would be sent, 1 skipped (id_conflict=1)',
    )
  })

  it('omits the parentheses without skips', () => {
    expect(formatSummary({ sent: 0, skipped: {} }, false)).toBe('Done: 0 sent, 0 skipped')
  })
})

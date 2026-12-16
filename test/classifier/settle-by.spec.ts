import { describe, expect, it } from 'vitest'
import { settleBy } from '../../src/classifier/settle-by.js'

describe('settleBy', () => {
  it('rejects with the timeout reason when the work never settles', async () => {
    const never = new Promise<string>(() => undefined)
    const started = Date.now()

    const error = await settleBy(never, AbortSignal.timeout(30)).catch((e: unknown) => e)

    expect((error as Error).name).toBe('TimeoutError')
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('resolves with the work result when it settles first', async () => {
    await expect(settleBy(Promise.resolve('ok'), AbortSignal.timeout(1000))).resolves.toBe('ok')
  })

  it('rejects with the work error when it fails first', async () => {
    await expect(settleBy(Promise.reject(new Error('boom')), AbortSignal.timeout(1000))).rejects.toThrow('boom')
  })

  it('rejects at once with the reason of a signal that is already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new DOMException('stop', 'AbortError'))
    const error = await settleBy(new Promise<string>(() => undefined), controller.signal).catch((e: unknown) => e)
    expect((error as Error).name).toBe('AbortError')
  })

  it('ignores a late failure of the abandoned work (no unhandled rejection)', async () => {
    let fail!: (e: Error) => void
    const late = new Promise<string>((_, reject) => {
      fail = reject
    })
    const result = settleBy(late, AbortSignal.timeout(20)).catch((e: unknown) => e)
    expect(((await result) as Error).name).toBe('TimeoutError')
    fail(new Error('late'))
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
})

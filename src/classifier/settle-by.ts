/**
 * Settles with `work`, or rejects with the signal's reason as soon as the signal aborts, whichever is first.
 * Bounds an attempt even when `work` ignores the signal (the Basal engine calls transport.model() without it).
 * The abandoned `work` keeps running in the background; its late result or error is dropped.
 */
export function settleBy<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the abort reason (TimeoutError/AbortError) is forwarded unchanged; callers classify it by name
      reject(signal.reason)
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    void work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort))
  })
}

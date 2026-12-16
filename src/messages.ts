// Helpers shared by the services that read Kafka messages and dead-letter the ones they cannot handle.

// A DLQ message must stay below the broker's message size limit (1 MB by default). JSON escaping can turn one
// character into six bytes, so the cap is far below that. The full payload stays in the source topic.
export const MAX_RAW_CHARS = 100_000
export const MAX_ERROR_CHARS = 500

// Postgres text cannot hold NUL, and JSON can encode it. A lone surrogate is not valid UTF-16: the driver writes it
// as U+FFFD, so the stored text would differ from the one on the topics. Both are rejected here (and by the API
// with 400) rather than failing or altering the write on every redelivery.
export function cleanString(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !value.includes('\u0000') && value.isWellFormed()
}

/** A parsable string within 1970..9999 as normalized ISO 8601, else null. Outside that range toISOString() writes an expanded year that Postgres rejects. */
export function normalizeReceivedAt(value: unknown): string | null {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN
  if (!(ms >= 0 && ms <= Date.UTC(9999, 11, 31, 23, 59, 59, 999))) return null
  return new Date(ms).toISOString()
}

// Several of our error classes (NotRecordedError, UnsupportedModelError) keep the default name 'Error'.
export function errorName(err: unknown): string {
  if (!(err instanceof Error)) return typeof err
  return err.name === 'Error' ? err.constructor.name : err.name
}

export function describeError(err: unknown): string {
  const text = err instanceof Error ? `${errorName(err)}: ${err.message}` : 'non-Error value thrown'
  return text.slice(0, MAX_ERROR_CHARS)
}

/** The plain `name` of a thrown value, for the services' own log lines. (errorName above also resolves the class of a bare Error.) */
export function thrownName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
}

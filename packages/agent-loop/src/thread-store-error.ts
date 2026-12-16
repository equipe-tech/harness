import { Data } from 'effect'
import { isSqlError } from 'effect/sql/SqlError'

export class ThreadStoreError extends Data.TaggedError('ThreadStoreError')<{
  readonly operation: 'open' | 'append' | 'read'
  readonly cause: unknown
}> {}

export const isReaderAdmissionFailure = (error: unknown) => {
  const cause =
    error instanceof ThreadStoreError && error.operation !== 'append' ? error.cause : error

  return (
    isSqlError(cause) &&
    cause.reason._tag === 'LockTimeoutError' &&
    cause.reason.operation === 'acquire'
  )
}

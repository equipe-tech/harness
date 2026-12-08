import { Data } from 'effect'

export class ThreadCatalogError extends Data.TaggedError('ThreadCatalogError')<{
  readonly operation: 'open' | 'create' | 'find' | 'update'
  readonly cause: unknown
}> {}

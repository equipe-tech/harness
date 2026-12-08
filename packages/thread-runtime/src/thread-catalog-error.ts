import { Data } from 'effect'

export class ThreadCatalogError extends Data.TaggedError('ThreadCatalogError')<{
  readonly operation: 'open' | 'create' | 'find' | 'update'
  readonly cause: unknown
}> {}

export const onFindError = (cause: unknown) => new ThreadCatalogError({ operation: 'find', cause })

export const onUpdateError = (cause: unknown) =>
  new ThreadCatalogError({ operation: 'update', cause })

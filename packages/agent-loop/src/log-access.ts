import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import type { GrantedLogQuery, LogQuery, SavedLogQuery } from './thread-log.ts'
import { ToolFailure } from './tool-registry.ts'

type InheritedGrant = { readonly through: number; readonly later: 'user' | undefined }

type LogGrant = 'user' | 'all' | InheritedGrant

export type LogAccess = (
  sql: SqlClient.SqlClient,
  source: ThreadId,
) => Effect.Effect<LogGrant, ToolFailure>

export const inaccessible = () =>
  new ToolFailure({ message: 'Referenced thread is unavailable for this request.' })

export const authorizeIndex = (sql: SqlClient.SqlClient, source: ThreadId, access?: LogAccess) =>
  access
    ? access(sql, source).pipe(
        Effect.filterOrFail((grant) => grant !== 'user', inaccessible),
        Effect.asVoid,
      )
    : Effect.void

const userBounds = (query: SavedLogQuery): Effect.Effect<SavedLogQuery, ToolFailure> =>
  query.source && query.source !== 'user'
    ? Effect.fail(new ToolFailure({ message: 'Only user messages are shared for this thread.' }))
    : Effect.succeed({ ...query, source: 'user', anchor: 'user' })

const usesLaterGrant = ({ source, from = 1 }: SavedLogQuery, { through, later }: InheritedGrant) =>
  later !== undefined && (source === 'user' || from > through)

const inheritedBounds = <Query extends SavedLogQuery>(
  query: Query,
  { through }: InheritedGrant,
): Effect.Effect<GrantedLogQuery<Query>, ToolFailure> =>
  Math.max(query.from ?? 1, query.relatedTo ?? 1) > through
    ? Effect.fail(
        new ToolFailure({
          message: `This thread reads the referenced thread only through sequence ${through}.`,
        }),
      )
    : Effect.succeed({
        ...query,
        through: Math.min(query.through ?? through, through),
        grantedThrough: through,
      })

export const permittedBounds = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  query: SavedLogQuery,
  access?: LogAccess,
): Effect.fn.Return<GrantedLogQuery<SavedLogQuery>, ToolFailure> {
  const grant = access ? yield* access(sql, source) : 'all'

  if (grant === 'all') {
    return query
  }

  return yield* grant === 'user' || usesLaterGrant(query, grant)
    ? userBounds(query)
    : inheritedBounds(query, grant)
})

export const indexedBounds = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  query: LogQuery,
  access?: LogAccess,
): Effect.fn.Return<GrantedLogQuery<LogQuery>, ToolFailure> {
  const grant = access ? yield* access(sql, source) : 'all'

  if (grant === 'all') {
    return query
  }

  return yield* grant === 'user' || usesLaterGrant(query, grant)
    ? inaccessible()
    : inheritedBounds(query, grant)
})

export const sharedEvents = (events: ReadonlyArray<ThreadEvent>): ReadonlyArray<ThreadEvent> =>
  events.map((event) => {
    if (event._tag === 'InputQueued') {
      return { ...event, attachments: [], mentions: [] }
    }

    if (event._tag === 'ToolCallFinished' && event.cellDelivery?.images) {
      const { images: _images, ...cellDelivery } = event.cellDelivery

      return { ...event, cellDelivery }
    }

    return event
  })

import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import type { LogQuery } from './thread-log.ts'
import { ToolFailure } from './tool-registry.ts'

export type LogAccess = (
  sql: SqlClient.SqlClient,
  source: ThreadId,
) => Effect.Effect<'user' | 'all', ToolFailure>

const inaccessible = () =>
  new ToolFailure({ message: 'Referenced thread is unavailable for this request.' })

export const authorizeIndex = (sql: SqlClient.SqlClient, source: ThreadId, access?: LogAccess) =>
  access
    ? access(sql, source).pipe(
        Effect.filterOrFail((mode) => mode === 'all', inaccessible),
        Effect.asVoid,
      )
    : Effect.void

export const permittedBounds = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  query: LogQuery,
  access?: LogAccess,
): Effect.fn.Return<LogQuery, ToolFailure> {
  const bounds = query.relatedTo === undefined ? query : {}

  if (!access || (yield* access(sql, source)) === 'all') {
    return bounds
  }

  if (query.source && query.source !== 'user') {
    return yield* inaccessible()
  }

  return { ...bounds, source: 'user' }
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

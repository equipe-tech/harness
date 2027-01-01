import { savedWaits } from '@harness/agent-loop/background-waits'
import {
  coordinationAccessSql,
  coordinationBindings,
} from '@harness/agent-loop/coordination-append'
import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { hasQueuedUserInput, submittedInput } from '@harness/agent-loop/thread-projections'
import { followRequest } from '@harness/agent-loop/thread-requests'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import type { CommandSessions } from '@harness/tools/command-sessions'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import { heldWaits } from './request-progress.ts'
import type { ThreadChanges } from './thread-changes.ts'
import type { makeThreadWatches } from './thread-watches.ts'

type Host = {
  readonly authority: ThreadAuthority
  readonly background: Pick<CommandSessions['Service']['background'], 'stop' | 'acknowledge'>
  readonly watches: Pick<Effect.Success<ReturnType<typeof makeThreadWatches>>, 'discard'>
  readonly changes: ThreadChanges
}

const claim = (id: ThreadId, waits: ReadonlyArray<number>, source: ThreadId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const access = coordinationBindings({ coordination: { source, target: id } })

        if ((yield* sql.unsafe(coordinationAccessSql, access)).length === 0) {
          return yield* new WorkspaceError({ reason: 'Unauthorized' })
        }

        return yield* savedWaits(sql).claim(id, waits)
      }),
    ),
  )

export const makeRequestWaitCancellation = (
  database: string,
  { authority, background, watches, changes }: Host,
) => {
  const cancellable = Effect.fnUntraced(function* (
    id: ThreadId,
    request: InputId,
    source: ThreadId,
  ) {
    const store = yield* ThreadStore
    const events = yield* store.read(id)
    const input = submittedInput(events, request)
    const state = followRequest(request, events)

    if (
      state._tag !== 'Held' ||
      state.shared ||
      input?._tag !== 'InputQueued' ||
      input.origin?.thread !== source ||
      hasQueuedUserInput(events)
    ) {
      return []
    }

    const waits = heldWaits(state, yield* store.backgroundWaits(id), events)

    return waits.every(({ inputId }) => inputId === null) ? waits : []
  })

  const cancel = Effect.fnUntraced(
    function* (id: ThreadId, request: InputId, source: ThreadId) {
      const waits = yield* cancellable(id, request, source)

      if (waits.length === 0) {
        return 'unchanged' as const
      }

      const claimed = yield* claim(
        id,
        waits.map((wait) => wait.id),
        source,
      )

      for (const wait of waits.filter((entry) => claimed.includes(entry.id))) {
        if (wait.watch) {
          const { target } = wait.watch

          yield* watches.discard(id, wait.id, target.kind === 'room' ? target.room : undefined)
        } else {
          background.stop(id, wait.id)

          background.acknowledge(id, wait.id)
        }
      }

      if (claimed.length === 0) {
        return 'unchanged' as const
      }

      changes.publish(id, 'Durable')

      return 'cancelled' as const
    },
    Effect.provide([ThreadStore.sqlite(database), threadDatabaseWriter(database)]),
    Effect.mapError((error) =>
      error instanceof WorkspaceError ? error : new WorkspaceError({ reason: 'Unavailable' }),
    ),
    Effect.uninterruptible,
  )

  return (id: ThreadId, request: InputId, source: ThreadId) =>
    authority
      .withOwnership(id, () => cancel(id, request, source))
      .pipe(Effect.catchTag('ThreadLockError', () => Effect.succeed('unchanged' as const)))
}

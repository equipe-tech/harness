import { hasUnreadRoomPosts } from '@harness/agent-loop/room-posts'
import { parkedOnWorkers, taskContinuation } from '@harness/agent-loop/task-delegation'
import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { unreadNotices } from '@harness/agent-loop/thread-notices'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export type ParkedResumption = {
  readonly resumable: boolean
  readonly noticed: boolean
  readonly parked: boolean
}

export const parkedResumption = (
  events: ReadonlyArray<ThreadEvent>,
  replied: boolean,
): ParkedResumption => {
  const parked = parkedOnWorkers(events, projectThreadRun(events).runId)

  return {
    resumable: replied || taskContinuation(events) === 'Ready',
    noticed: parked && unreadNotices(events).length > 0,
    parked,
  }
}

export const makeCanResume = (
  database: string,
  held: (id: ThreadId) => Effect.Effect<boolean> = () => Effect.succeed(false),
) => {
  const { access } = makeCoordination(database)
  const reader = threadDatabaseReader(database)

  const unread = (id: ThreadId) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => hasUnreadRoomPosts(sql, id)).pipe(
      Effect.provide(reader),
    )

  return Effect.fnUntraced(function* (
    id: ThreadId,
    { resumable, noticed, parked }: ParkedResumption,
  ) {
    if (resumable) {
      return !(yield* held(id))
    }

    return (noticed || (parked && (yield* unread(id)))) && (yield* Effect.isSuccess(access(id)))
  })
}

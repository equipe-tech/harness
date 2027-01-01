import { coordinationCheck } from '@harness/agent-loop/coordination-append'
import { parkedOnWorkers, taskContinuation } from '@harness/agent-loop/task-delegation'
import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { unreadNotices } from '@harness/agent-loop/thread-notices'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import { hasUnreadRoomPosts } from '@harness/agent-loop/unread-room-posts'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadOrigin } from '@harness/contracts/thread-event'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import { invitationRun } from './invitation-run.ts'

export type ParkedResumption = {
  readonly peer?: {
    readonly origin: ThreadOrigin
    readonly runId: RunId
    readonly inputId: ThreadOrigin['request']
  }
  readonly resumable: boolean
  readonly noticed: boolean
  readonly parked: boolean
}

export const parkedResumption = (
  events: ReadonlyArray<ThreadEvent>,
  replied: boolean,
): ParkedResumption => {
  const { runId } = projectThreadRun(events)
  const parked = parkedOnWorkers(events, runId)
  const peer = runId && invitationRun(events, runId)

  return {
    ...(peer && !peer.takeover && { peer }),
    resumable: replied || taskContinuation(events) === 'Ready',
    noticed: parked && unreadNotices(events).length > 0,
    parked,
  }
}

export const makeCanResume = (
  database: string,
  held: (id: ThreadId) => Effect.Effect<boolean>,
  teamPlanning = false,
) => {
  const { access } = makeCoordination(database)
  const reader = threadDatabaseReader(database)

  const unread = (id: ThreadId) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => hasUnreadRoomPosts(sql, id)).pipe(
      Effect.provide(reader),
    )

  const allowed = (
    target: ThreadId,
    { origin, runId, inputId }: NonNullable<ParkedResumption['peer']>,
  ) => {
    if (!teamPlanning || !origin.invitation) {
      return Effect.succeed(false)
    }

    const { query, params } = coordinationCheck({
      coordination: {
        source: origin.thread,
        target,
        invitation: {
          target,
          objective: origin.invitation,
          request: origin.request,
          inputId,
          runId,
        },
      },
    })

    return Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(query, params)).pipe(
      Effect.provide(reader),
      Effect.match({ onFailure: () => false, onSuccess: (rows) => rows.length > 0 }),
    )
  }

  return Effect.fnUntraced(function* (
    id: ThreadId,
    { resumable, noticed, parked, peer }: ParkedResumption,
  ) {
    if (peer && !(yield* allowed(id, peer))) {
      return false
    }

    if (resumable) {
      return !(yield* held(id))
    }

    return (noticed || (parked && (yield* unread(id)))) && (yield* Effect.isSuccess(access(id)))
  })
}

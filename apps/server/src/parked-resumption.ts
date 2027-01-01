import { continuingInvitation, invitationRun } from '@harness/agent-loop/run-authority'
import { parkedOnWorkers, taskContinuation } from '@harness/agent-loop/task-delegation'
import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { unreadNotices } from '@harness/agent-loop/thread-notices'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import type { WorkerCall } from '@harness/agent-loop/thread-status'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import { hasUnreadRoomPosts } from '@harness/agent-loop/unread-room-posts'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import { invitationAccess } from './invitation-run.ts'
import { deliverableCalls } from './worker-stops.ts'

export type ParkedResumption = {
  readonly peer?: NonNullable<ReturnType<typeof invitationRun>>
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
  const peer = runId && continuingInvitation(events, runId)

  return {
    ...(peer && { peer }),
    resumable: replied || taskContinuation(events) === 'Ready',
    noticed: parked && unreadNotices(events).length > 0,
    parked,
  }
}

export const makeWorkerAdmission = (
  database: string,
  teamPlanning: boolean,
  read: ThreadStore['Service']['read'],
) => {
  const allowed = invitationAccess(teamPlanning ? threadDatabaseReader(database) : undefined)

  return (id: ThreadId, call: WorkerCall, events: ReadonlyArray<ThreadEvent>) => {
    const peer = invitationRun(events, call.runId)
    const invited = peer && (!peer.takeover || call.sequence < peer.takeover)

    const deliver = <A, E>(action: () => Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        const pending = deliverableCalls(yield* read(id))

        if (!pending.some((entry) => entry.call.sequence === call.sequence)) {
          return 'Skipped' as const
        }

        if (invited && !(yield* allowed(id, peer))) {
          return 'Pending' as const
        }

        return yield* action()
      })

    return { prepare: invited ? deliver : Effect.suspend, deliver }
  }
}

export type WorkerAdmission = ReturnType<ReturnType<typeof makeWorkerAdmission>>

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

  const allowed = invitationAccess(teamPlanning ? reader : undefined)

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

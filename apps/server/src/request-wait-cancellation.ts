import { savedWaits } from '@harness/agent-loop/background-waits'
import type { SavedWait } from '@harness/agent-loop/background-waits'
import {
  coordinationAccessSql,
  coordinationBindings,
} from '@harness/agent-loop/coordination-append'
import { eventWriter } from '@harness/agent-loop/event-writer'
import { invitationOwnsRun, queuedInvitationReports } from '@harness/agent-loop/run-cancellation'
import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import {
  hasQueuedUserInput,
  openCommandSessions,
  submittedInput,
} from '@harness/agent-loop/thread-projections'
import { followRequest } from '@harness/agent-loop/thread-requests'
import type { RequestOutcome } from '@harness/agent-loop/thread-requests'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadOrigin } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import type { CommandSessions } from '@harness/tools/command-sessions'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import type { AgentDelivery } from './agent-delivery.ts'
import type { Delivery } from './request-delivery.ts'
import { heldWaits } from './request-progress.ts'
import type { ThreadChanges } from './thread-changes.ts'
import type { makeThreadWatches } from './thread-watches.ts'

type Host = {
  readonly authority: ThreadAuthority
  readonly background: Pick<CommandSessions['Service']['background'], 'stop' | 'acknowledge'>
  readonly watches: Pick<Effect.Success<ReturnType<typeof makeThreadWatches>>, 'discard'>
  readonly wake: (id: ThreadId) => void
  readonly changes: ThreadChanges
}

type Cancellation = {
  readonly waits: ReadonlyArray<SavedWait>
  readonly queued: ReadonlyArray<InputId>
}

const stoppedBy = (
  events: ReadonlyArray<ThreadEvent>,
  source: ThreadId,
  { request, status, targetRun }: RequestOutcome,
) =>
  status === 'cancelled' &&
  targetRun &&
  events.some(
    (event) =>
      event._tag === 'InputAccepted' && event.runId === targetRun && event.inputId !== request,
  ) &&
  events.some(
    (event) =>
      event._tag === 'RunCancelled' && event.runId === targetRun && event.source === source,
  )
    ? targetRun
    : undefined

export const withdrawOnClose = Effect.fnUntraced(function* (
  cancel: AgentDelivery['cancelAgent'],
  { source, intent }: Delivery,
  outcome: RequestOutcome,
  events?: ReadonlyArray<ThreadEvent>,
) {
  const { target, request, invitation } = intent

  if (!invitation && outcome.reason !== 'Unauthorized') {
    return
  }

  const stoppedRun = events && stoppedBy(events, source, outcome)

  if (events && !stoppedRun && !queuedInvitationReports(events, source, intent).length) {
    return
  }

  yield* cancel(target, request, {
    source,
    queuedOnly: true,
    ...(stoppedRun && { stoppedRun }),
  }).pipe(
    Effect.catchIf(
      ({ reason }) => reason === 'NotFound',
      () => Effect.void,
    ),
  )
})

const claim = (id: ThreadId, { waits, queued }: Cancellation, source: ThreadId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const access = coordinationBindings({ coordination: { source, target: id } })

        if ((yield* sql.unsafe(coordinationAccessSql, access)).length === 0) {
          return yield* new WorkspaceError({ reason: 'Unauthorized' })
        }

        const ids = waits.map((wait) => wait.id)
        const claimed = ids.length ? yield* savedWaits(sql).claim(id, ids) : []

        const write = eventWriter(sql)

        for (const inputId of queued) {
          yield* write(id, { _tag: 'InputWithdrawn', inputId })
        }

        return claimed
      }),
    ),
  )

const waitOwner = (
  events: ReadonlyArray<ThreadEvent>,
  request: InputId,
  source: ThreadId,
  stoppedRun?: RunId,
) => {
  const state = followRequest(request, events)

  if (!stoppedRun) {
    return state
  }

  if (state._tag !== 'ThreadRequestClosed' || stoppedBy(events, source, state) !== stoppedRun) {
    return
  }

  const start = events.findIndex(
    (event) => event._tag === 'InputAccepted' && event.runId === stoppedRun,
  )

  return followRequest(request, events.slice(0, start))
}

const requestOrigin = (events: ReadonlyArray<ThreadEvent>, request: InputId, source: ThreadId) => {
  const input = submittedInput(events, request)
  const origin = input?._tag === 'InputQueued' ? input.origin : undefined

  return origin?.kind === 'Request' && origin.request === request && origin.thread === source
    ? origin
    : undefined
}

const cancellationPlan = (
  events: ReadonlyArray<ThreadEvent>,
  origin: ThreadOrigin,
  waits: ReadonlyArray<SavedWait>,
) => {
  const queued = origin.invitation
    ? queuedInvitationReports(events, origin.thread, origin).map(({ inputId }) => inputId)
    : []

  if (waits.length === 0 && queued.length === 0) {
    return
  }

  return waits.every(({ inputId }) => inputId === null || queued.includes(inputId))
    ? { waits, queued, commands: origin.invitation && openCommandSessions(events) }
    : undefined
}

export const makeRequestWaitCancellation = (
  database: string,
  { authority, background, watches, wake, changes }: Host,
) => {
  const cancellable = Effect.fnUntraced(function* (
    id: ThreadId,
    request: InputId,
    source: ThreadId,
    stoppedRun?: RunId,
  ) {
    const store = yield* ThreadStore
    const events = yield* store.read(id)
    const origin = requestOrigin(events, request, source)

    if (!origin) {
      return
    }

    const state = waitOwner(events, request, source, stoppedRun)

    if (state?._tag !== 'Held' || state.shared) {
      return
    }

    if (
      origin.invitation
        ? !invitationOwnsRun(events, state.runId, origin)
        : stoppedRun || hasQueuedUserInput(events)
    ) {
      return
    }

    return cancellationPlan(
      events,
      origin,
      heldWaits(state, yield* store.backgroundWaits(id), events),
    )
  })

  const cancel = Effect.fnUntraced(
    function* (id: ThreadId, request: InputId, source: ThreadId, stoppedRun?: RunId) {
      const pending = yield* cancellable(id, request, source, stoppedRun)

      if (!pending) {
        return 'unchanged' as const
      }

      const { waits, queued, commands } = pending
      const claimed = yield* claim(id, pending, source)

      for (const wait of waits.filter((entry) => claimed.includes(entry.id))) {
        if (wait.watch) {
          const { target } = wait.watch

          yield* watches.discard(id, wait.id, target.kind === 'room' ? target.room : undefined)
        } else if (!commands || commands.get(wait.id) === wait.runId) {
          background.stop(id, wait.id)

          background.acknowledge(id, wait.id)
        }
      }

      if (claimed.length === 0 && queued.length === 0) {
        return 'unchanged' as const
      }

      changes.publish(id, 'Durable')

      return queued.length ? ('withdrawn' as const) : ('cancelled' as const)
    },
    Effect.provide([ThreadStore.sqlite(database), threadDatabaseWriter(database)]),
    Effect.mapError((error) =>
      error instanceof WorkspaceError ? error : new WorkspaceError({ reason: 'Unavailable' }),
    ),
  )

  return (id: ThreadId, request: InputId, source: ThreadId, stoppedRun?: RunId) =>
    authority
      .withOwnership(id, () => cancel(id, request, source, stoppedRun))
      .pipe(
        Effect.map((result) => {
          if (result !== 'withdrawn') {
            return result
          }

          wake(id)

          return 'cancelled' as const
        }),
        Effect.catchTag('ThreadLockError', ({ reason }) =>
          stoppedRun
            ? Effect.fail(new WorkspaceError({ reason }))
            : Effect.succeed('unchanged' as const),
        ),
        Effect.uninterruptible,
      )
}

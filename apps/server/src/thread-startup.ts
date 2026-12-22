import type { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Exit, Schedule } from 'effect'

import { rejection } from './thread-attempt.ts'
import type { ThreadChanges } from './thread-changes.ts'
import { unavailable } from './workspace-unavailable.ts'

type PendingCreation = {
  readonly request: CreateThread
  readonly done: Deferred.Deferred<ThreadId, WorkspaceError>
}

export const threadStartup = Effect.fnUntraced(function* (
  catalog: ThreadCatalog['Service'],
  changes: ThreadChanges,
  submit: (
    request: CreateThread,
    startId?: ThreadId,
    recovering?: boolean,
  ) => Effect.Effect<ThreadId, WorkspaceError>,
) {
  const scope = yield* Effect.scope
  const { starts } = catalog

  const launch = (id: ThreadId, request: CreateThread, recovering = false) =>
    submit(request, id, recovering).pipe(
      Effect.exit,
      Effect.flatMap((exit) =>
        starts
          .settle(id, Exit.isSuccess(exit) ? null : rejection(exit.cause).reason)
          .pipe(Effect.retry({ schedule: Schedule.spaced('1 second') })),
      ),
      Effect.tap(() => Effect.sync(() => changes.publish(id, 'Interactive'))),
      Effect.forkIn(scope),
    )

  const unfinished = yield* starts.unfinished.pipe(Effect.orDie)

  for (const { id, request } of unfinished) {
    yield* launch(id, request, true)
  }

  const check = (pending: ReturnType<typeof starts.includes>) =>
    pending.pipe(
      Effect.mapError(unavailable),
      Effect.flatMap((starting) =>
        starting ? Effect.fail(new WorkspaceError({ reason: 'Busy' })) : Effect.void,
      ),
    )

  const reserve = Effect.fnUntraced(function* (request: CreateThread) {
    const reserved = yield* starts.reserve(request).pipe(Effect.mapError(unavailable))

    if (reserved._tag === 'NotFound') {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }

    if (reserved._tag === 'Conflict') {
      return yield* new WorkspaceError({ reason: 'InvalidInput' })
    }

    if (reserved._tag === 'Start') {
      changes.publish(reserved.id, 'Interactive')

      yield* launch(reserved.id, request)
    }

    return reserved
  }, Effect.uninterruptible)

  const pending = new Map<InputId, PendingCreation>()

  const start = (request: CreateThread) =>
    request.background
      ? reserve(request).pipe(
          Effect.flatMap((result) =>
            result._tag === 'Saved' ? submit(request) : Effect.succeed(result.id),
          ),
        )
      : check(starts.hasOrigin(request.inputId)).pipe(Effect.andThen(submit(request)))

  const create = (request: CreateThread) =>
    Effect.uninterruptibleMask((restore) => {
      const current = pending.get(request.inputId)

      if (current) {
        return starts.sameRequest(current.request, request)
          ? restore(Deferred.await(current.done))
          : Effect.fail(new WorkspaceError({ reason: 'InvalidInput' }))
      }

      const done = Deferred.makeUnsafe<ThreadId, WorkspaceError>()

      pending.set(request.inputId, { request, done })

      return restore(start(request)).pipe(
        Effect.onExit((exit) => {
          pending.delete(request.inputId)

          return Deferred.done(done, exit)
        }),
      )
    })

  return { create, ensureReady: (id: ThreadId) => check(starts.includes(id)) }
})

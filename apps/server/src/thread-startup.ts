import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Exit, Schedule } from 'effect'

import { rejection } from './thread-attempt.ts'
import type { ThreadChanges } from './thread-changes.ts'
import { unavailable } from './workspace-unavailable.ts'

export const threadStartup = Effect.fnUntraced(function* (
  catalog: ThreadCatalog['Service'],
  changes: ThreadChanges,
  submit: (request: CreateThread, startId?: ThreadId) => Effect.Effect<ThreadId, WorkspaceError>,
) {
  const scope = yield* Effect.scope
  const { starts } = catalog

  const launch = (id: ThreadId, request: CreateThread) =>
    submit(request, id).pipe(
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
    yield* launch(id, request)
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

  const create = (request: CreateThread) =>
    request.background
      ? reserve(request).pipe(
          Effect.flatMap((result) =>
            result._tag === 'Saved' ? submit(request) : Effect.succeed(result.id),
          ),
        )
      : check(starts.hasOrigin(request.inputId)).pipe(Effect.andThen(submit(request)))

  return { create, ensureReady: (id: ThreadId) => check(starts.includes(id)) }
})

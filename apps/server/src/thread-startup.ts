import { ThreadGroup } from '@harness/contracts/coordination'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import { CreateThread, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Equal, Exit, Schedule, Schema } from 'effect'

import { rejection } from './thread-attempt.ts'
import type { ThreadChanges } from './thread-changes.ts'
import { unavailable } from './workspace-unavailable.ts'

type AgentStart = { readonly source: ThreadId; readonly target: ThreadId; readonly title: string }

type PendingCreation = {
  readonly request: CreateThread
  readonly agent: AgentStart | undefined
  readonly done: Deferred.Deferred<ThreadId, WorkspaceError>
}

const validRequest = Schema.is(CreateThread)
const validTitle = Schema.is(ThreadGroup.fields.name)

const validAgentStart = (request: CreateThread, title: string) =>
  validRequest(request) &&
  validTitle(title) &&
  request.group === undefined &&
  !request.mentions?.length &&
  !request.attachmentIds?.length &&
  request.checkout._tag !== 'Branch' &&
  request.checkout._tag !== 'BranchWorktree'

export const placementError = ({ cause }: { readonly cause: unknown }) =>
  cause instanceof WorkspaceError ? cause : unavailable()

type AgentReservation = Exclude<
  Effect.Success<ReturnType<ThreadCatalog['Service']['starts']['reserveAgent']>>,
  { readonly _tag: 'Conflict' | 'NotFound' }
>

export const threadStartup = Effect.fnUntraced(function* (
  catalog: ThreadCatalog['Service'],
  changes: ThreadChanges,
  submit: (
    request: CreateThread,
    startId?: ThreadId,
    recovering?: boolean,
  ) => Effect.Effect<ThreadId, WorkspaceError>,
  place: (
    request: CreateThread,
    agent: AgentStart,
    reservation: AgentReservation,
  ) => Effect.Effect<void, WorkspaceError>,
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
    const reserved = yield* starts.reserve(request).pipe(Effect.mapError(placementError))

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

  const startAgent = Effect.fnUntraced(function* (request: CreateThread, agent: AgentStart) {
    const { target, title } = agent

    if (!validAgentStart(request, title)) {
      return yield* new WorkspaceError({ reason: 'InvalidInput' })
    }

    const reserved = yield* starts.reserveAgent(target, request).pipe(Effect.mapError(unavailable))

    if (reserved._tag === 'NotFound' || reserved._tag === 'Conflict') {
      return yield* new WorkspaceError({
        reason: reserved._tag === 'NotFound' ? 'NotFound' : 'InvalidInput',
      })
    }

    yield* place(request, agent, reserved)

    if (reserved.allocation !== null) {
      yield* starts.finishAllocation(target, reserved.allocation).pipe(Effect.mapError(unavailable))
    }

    if (reserved._tag !== 'Saved') {
      changes.publish(target, 'Interactive')
    }

    return target
  })

  const start = (request: CreateThread) =>
    request.background
      ? reserve(request).pipe(
          Effect.flatMap((result) =>
            result._tag === 'Saved' ? submit(request) : Effect.succeed(result.id),
          ),
        )
      : check(starts.hasOrigin(request.inputId)).pipe(Effect.andThen(submit(request)))

  const create = (request: CreateThread, agent?: AgentStart) =>
    Effect.uninterruptibleMask((restore) => {
      const current = pending.get(request.inputId)

      if (current) {
        return Equal.equals(current.agent, agent) && starts.sameRequest(current.request, request)
          ? restore(Deferred.await(current.done))
          : Effect.fail(new WorkspaceError({ reason: 'InvalidInput' }))
      }

      const done = Deferred.makeUnsafe<ThreadId, WorkspaceError>()

      pending.set(request.inputId, { request, agent, done })

      return restore(agent ? startAgent(request, agent) : start(request)).pipe(
        Effect.onExit((exit) => {
          pending.delete(request.inputId)

          return Deferred.done(done, exit)
        }),
      )
    })

  return {
    create: (request: CreateThread) => create(request),
    placeAgent: (target: ThreadId, request: CreateThread, title: string, source: ThreadId) =>
      create(request, { source, target, title }).pipe(Effect.asVoid),
    ensureReady: (id: ThreadId) => check(starts.includes(id)),
  }
})

import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Equal, Exit, Schedule } from 'effect'
import type { Option } from 'effect'

import { checkRemoteSource } from './remote-project.ts'
import { rejection } from './thread-attempt.ts'
import type { ThreadChanges } from './thread-changes.ts'
import { unavailable } from './workspace-unavailable.ts'

type AgentStart = {
  readonly source: ThreadId
  readonly target: ThreadId
  readonly title: string | undefined
}

export type AgentBase = Effect.Effect<Option.Option<string>, WorkspaceError>

type PendingCreation = {
  readonly request: CreateThread
  readonly agent: AgentStart | undefined
  readonly done: Deferred.Deferred<ThreadId, WorkspaceError>
}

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
    base: AgentBase | undefined,
  ) => Effect.Effect<void, WorkspaceError>,
) {
  const scope = yield* Effect.scope
  const { starts } = catalog

  const settle = Effect.fnUntraced(function* (
    id: ThreadId,
    exit: Exit.Exit<ThreadId, WorkspaceError>,
  ) {
    if (Exit.isFailure(exit)) {
      yield* changes.startup.fail(id)
    }

    yield* starts
      .settle(id, Exit.isSuccess(exit) ? null : rejection(exit.cause).reason)
      .pipe(Effect.retry({ schedule: Schedule.spaced('1 second') }))

    if (Exit.isSuccess(exit)) {
      changes.startup.forget(id)
    }

    changes.publish(id, 'Interactive')
  })

  const launch = (id: ThreadId, request: CreateThread, recovering = false) =>
    changes.startup.begin(id, request).pipe(
      Effect.andThen(submit(request, id, recovering)),
      Effect.exit,
      Effect.flatMap((exit) => settle(id, exit)),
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

  const reserve = Effect.fnUntraced(function* (request: CreateThread, retryOnly = false) {
    const reserved = yield* starts.reserve(request, retryOnly).pipe(Effect.mapError(placementError))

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

  const startAgent = Effect.fnUntraced(function* (
    request: CreateThread,
    agent: AgentStart,
    base: AgentBase | undefined,
  ) {
    const { target } = agent

    if (request.checkout._tag === 'Branch' || request.checkout._tag === 'BranchWorktree') {
      return yield* new WorkspaceError({ reason: 'InvalidInput' })
    }

    yield* checkRemoteSource(catalog, agent.source, request)

    const reserved = yield* starts.reserveAgent(target, request).pipe(Effect.mapError(unavailable))

    if (reserved._tag === 'NotFound' || reserved._tag === 'Conflict') {
      return yield* new WorkspaceError({
        reason: reserved._tag === 'NotFound' ? 'NotFound' : 'InvalidInput',
      })
    }

    yield* place(request, agent, reserved, base)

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

  const create = (request: CreateThread, agent?: AgentStart, base?: AgentBase) =>
    Effect.uninterruptibleMask((restore) => {
      const current = pending.get(request.inputId)

      if (current) {
        return Equal.equals(current.agent, agent) && starts.sameRequest(current.request, request)
          ? restore(Deferred.await(current.done))
          : Effect.fail(new WorkspaceError({ reason: 'InvalidInput' }))
      }

      const done = Deferred.makeUnsafe<ThreadId, WorkspaceError>()

      pending.set(request.inputId, { request, agent, done })

      return restore(agent ? startAgent(request, agent, base) : start(request)).pipe(
        Effect.onExit((exit) => {
          pending.delete(request.inputId)

          return Deferred.done(done, exit)
        }),
      )
    })

  return {
    create: (request: CreateThread) => create(request),
    retryRemote: (request: CreateThread) => reserve(request, true).pipe(Effect.map(({ id }) => id)),
    remoteOrigin: (request: CreateThread) =>
      starts.remoteOrigin(request).pipe(
        Effect.mapError(unavailable),
        Effect.filterOrFail(
          (id) => id !== undefined,
          () => new WorkspaceError({ reason: 'NotFound' }),
        ),
      ),
    placeAgent: (
      target: ThreadId,
      request: CreateThread,
      title: string | undefined,
      source: ThreadId,
      base?: AgentBase,
    ) => create(request, { source, target, title }, base).pipe(Effect.asVoid),
    ensureReady: (id: ThreadId) => check(starts.includes(id)),
  }
})

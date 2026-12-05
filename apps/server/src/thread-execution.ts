import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { cancelSavedRun } from '@harness/agent-loop/run-cancellation'
import { activeRun } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import {
  harnessRuntimeLayer,
  readStoredThread,
  runtimeConfiguration,
  withThreadLock,
  workToolServices,
} from '@harness/thread-runtime/thread-runtime'
import type { StoredThread } from '@harness/thread-runtime/thread-runtime'
import { Cause, Context, Deferred, Effect, Exit, FileSystem, Layer, Option, Queue } from 'effect'

type RunStatus = 'Running' | 'Failed'

type Attempt = {
  readonly request: SubmitThreadInput
  readonly accepted: Deferred.Deferred<InputId, WorkspaceError>
}

export class ThreadExecution extends Context.Service<
  ThreadExecution,
  {
    readonly submit: (request: SubmitThreadInput) => Effect.Effect<InputId, WorkspaceError>
    readonly cancel: (id: ThreadId, runId: RunId) => Effect.Effect<void, WorkspaceError>
    readonly status: (id: ThreadId, revision?: number) => RunStatus | undefined
  }
>()('@harness/server/ThreadExecution') {
  static readonly readOnly = Layer.succeed(ThreadExecution, {
    submit: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    cancel: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    status: () => undefined,
  })
}

const savedEvents = (database: string, id: ThreadId) =>
  Effect.flatMap(ThreadStore, (store) => store.read(id)).pipe(
    Effect.provide(ThreadStore.sqlite(database)),
  )

const savedReceipt = (database: string, request: SubmitThreadInput) =>
  Effect.gen(function* () {
    const events = yield* savedEvents(database, request.id).pipe(
      Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })),
    )

    const prior = events.find(
      (event) => event._tag === 'InputQueued' && event.inputId === request.inputId,
    )

    if (prior?._tag !== 'InputQueued') {
      return Option.none<InputId>()
    }

    if (prior.text !== request.text) {
      return yield* new WorkspaceError({ reason: 'InvalidInput' })
    }

    return Option.some(prior.inputId)
  })

const rejection = (cause: Cause.Cause<unknown>) => {
  const error = cause.reasons.find((reason) => reason._tag === 'Fail')?.error

  if (error instanceof WorkspaceError) {
    return error
  }

  const busy =
    typeof error === 'object' &&
    error !== null &&
    '_tag' in error &&
    error._tag === 'ThreadLockError' &&
    'reason' in error &&
    error.reason === 'Busy'

  return new WorkspaceError({ reason: busy ? 'Busy' : 'Unavailable' })
}

const configuration = (thread: StoredThread) =>
  Effect.gen(function* () {
    const { models } = yield* ModelProvider
    const model = models.find(({ id }) => id === thread.model)
    const thinking = model?.thinkingLevels.find((level) => level === thread.thinking)
    const speed = model?.speeds.find((value) => value === thread.speed)

    if (!thinking || !speed) {
      return yield* new WorkspaceError({ reason: 'InvalidSettings' })
    }

    return runtimeConfiguration({ ...thread, thinking, speed })
  })

const pausedRunHold = '5 minutes'

const unavailable = () => new WorkspaceError({ reason: 'Unavailable' })

const cancelRun = (id: ThreadId, runId: RunId) =>
  Effect.flatMap(AgentLoop, (loop) => loop.cancel(id, runId)).pipe(Effect.mapError(unavailable))

const cancelledAfter = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) => {
  const queued = events.findIndex(
    (event) => event._tag === 'InputQueued' && event.inputId === inputId,
  )

  return queued >= 0 && events.slice(queued).some((event) => event._tag === 'RunCancelled')
}

const cancelled = (events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  events.some((event) => event._tag === 'RunCancelled' && event.runId === runId)

const storedThread = (database: string, id: ThreadId) =>
  readStoredThread(database, id).pipe(Effect.mapError(unavailable))

export const threadExecutionLayer = <E>(
  database: string,
  providers: (cwd: string) => Layer.Layer<ModelProvider, E>,
) =>
  Layer.effect(
    ThreadExecution,
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      const fs = yield* FileSystem.FileSystem
      const tools = yield* Layer.build(workToolServices)
      const attempts = new Map<ThreadId, Attempt>()
      const paused = new Map<ThreadId, Queue.Queue<Attempt, Cause.Done>>()
      const owners = new Map<ThreadId, (runId: RunId) => Effect.Effect<void, WorkspaceError>>()
      const held = new Set<ThreadId>()
      const failed = new Map<ThreadId, number>()

      const runtime = (thread: StoredThread) =>
        Effect.gen(function* () {
          const cwd = yield* fs
            .stat(thread.cwd)
            .pipe(Effect.mapError(() => new WorkspaceError({ reason: 'InvalidSettings' })))

          if (cwd.type !== 'Directory') {
            return yield* new WorkspaceError({ reason: 'InvalidSettings' })
          }

          const provider = yield* Layer.build(providers(thread.cwd)).pipe(
            Effect.mapError(() => new WorkspaceError({ reason: 'InvalidSettings' })),
          )

          const settings = yield* configuration(thread).pipe(Effect.provideContext(provider))

          return yield* Layer.build(
            harnessRuntimeLayer(database, thread.cwd, settings).pipe(
              Layer.provide([Layer.succeedContext(tools), Layer.succeedContext(provider)]),
            ),
          )
        })

      const attempt = ({ request, accepted }: Attempt) =>
        Effect.gen(function* () {
          const prior = yield* savedReceipt(database, request)

          if (Option.isSome(prior)) {
            return yield* Deferred.succeed(accepted, prior.value)
          }

          const loop = yield* AgentLoop
          const id = yield* loop.submit(request.id, request.text, 'Interrupt', request.inputId)

          failed.delete(request.id)

          yield* Deferred.succeed(accepted, id)

          yield* loop.run(request.id)
        })

      const recordFailure = (id: ThreadId) =>
        Effect.gen(function* () {
          const events = yield* savedEvents(database, id).pipe(Effect.orElseSucceed(() => []))

          failed.set(id, events.at(-1)?.sequence ?? 0)

          return events
        })

      const settle = (
        current: Attempt,
        exit: Exit.Exit<unknown, unknown>,
        inbox: Queue.Queue<Attempt, Cause.Done>,
      ) =>
        Effect.gen(function* () {
          const { request, accepted } = current

          held.delete(request.id)

          if (Exit.isSuccess(exit)) {
            attempts.delete(request.id)

            return false
          }

          if (!(yield* Deferred.isDone(accepted))) {
            yield* Deferred.fail(accepted, rejection(exit.cause))

            attempts.delete(request.id)

            return false
          }

          const saved = yield* savedEvents(database, request.id).pipe(
            Effect.orElseSucceed(() => []),
          )

          if (cancelledAfter(saved, request.inputId)) {
            failed.delete(request.id)

            attempts.delete(request.id)

            return false
          }

          const events = yield* recordFailure(request.id)
          const open = Option.isSome(activeRun(events))

          if (open) {
            held.add(request.id)

            paused.set(request.id, inbox)
          }

          attempts.delete(request.id)

          return open
        })

      const own = (first: Attempt) =>
        Effect.gen(function* () {
          const found = yield* storedThread(database, first.request.id)

          if (Option.isNone(found)) {
            return yield* new WorkspaceError({ reason: 'NotFound' })
          }

          const id = first.request.id
          const context = yield* runtime(found.value)
          const inbox = yield* Queue.unbounded<Attempt, Cause.Done>()
          let current = first

          owners.set(id, (runId) => cancelRun(id, runId).pipe(Effect.provideContext(context)))

          while (true) {
            const exit = yield* attempt(current).pipe(Effect.provideContext(context), Effect.exit)

            if (!(yield* settle(current, exit, inbox))) {
              return false
            }

            const next = yield* Queue.take(inbox).pipe(
              Effect.timeoutOption(pausedRunHold),
              Effect.catchIf(Cause.isDone, () => Effect.succeed(undefined)),
            )

            paused.delete(id)

            if (next === undefined) {
              return false
            }

            const queued = Option.isSome(next) ? next : yield* Queue.poll(inbox)

            if (Option.isNone(queued)) {
              return true
            }

            current = queued.value
          }
        }).pipe(
          Effect.scoped,
          Effect.tap((expired) => (expired ? recordFailure(first.request.id) : Effect.void)),
          Effect.ensuring(
            Effect.sync(() => {
              held.delete(first.request.id)

              owners.delete(first.request.id)
            }),
          ),
        )

      const start = (current: Attempt) =>
        withThreadLock(database, current.request.id, own(current)).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              if (Exit.isFailure(exit) && !(yield* Deferred.isDone(current.accepted))) {
                yield* Deferred.fail(current.accepted, rejection(exit.cause))
              }

              if (attempts.get(current.request.id) === current) {
                attempts.delete(current.request.id)
              }
            }),
          ),
          Effect.exit,
          Effect.interruptible,
          Effect.forkIn(scope),
        )

      const submit = (request: SubmitThreadInput) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            if (Option.isNone(yield* storedThread(database, request.id))) {
              return yield* new WorkspaceError({ reason: 'NotFound' })
            }

            const saved = yield* savedReceipt(database, request)

            if (Option.isSome(saved)) {
              return saved.value
            }

            const current = attempts.get(request.id)

            if (current) {
              if (
                current.request.inputId === request.inputId &&
                current.request.text === request.text
              ) {
                return yield* restore(Deferred.await(current.accepted))
              }

              return yield* new WorkspaceError({ reason: 'Busy' })
            }

            const accepted = yield* Deferred.make<InputId, WorkspaceError>()
            const next = { request, accepted }
            const inbox = paused.get(request.id)

            attempts.set(request.id, next)

            if (inbox === undefined || !Queue.offerUnsafe(inbox, next)) {
              yield* start(next)
            }

            return yield* restore(Deferred.await(accepted))
          }),
        )

      const cancelSaved = (id: ThreadId, runId: RunId) =>
        withThreadLock(
          database,
          id,
          cancelSavedRun(id, runId).pipe(
            Effect.provide(ThreadStore.sqlite(database)),
            Effect.mapError(unavailable),
          ),
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.catchTag('ThreadLockError', ({ reason }) =>
            Effect.fail(new WorkspaceError({ reason: reason === 'Busy' ? 'Busy' : 'Unavailable' })),
          ),
        )

      const cancel = (id: ThreadId, runId: RunId) =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            if (Option.isNone(yield* storedThread(database, id))) {
              return yield* new WorkspaceError({ reason: 'NotFound' })
            }

            const owner = owners.get(id)

            if (owner === undefined) {
              if (attempts.has(id)) {
                return yield* new WorkspaceError({ reason: 'Busy' })
              }

              yield* cancelSaved(id, runId)

              failed.delete(id)

              return
            }

            yield* owner(runId)

            const events = yield* savedEvents(database, id).pipe(Effect.mapError(unavailable))

            if (!cancelled(events, runId)) {
              return
            }

            held.delete(id)

            failed.delete(id)

            const inbox = paused.get(id)

            if (inbox !== undefined) {
              yield* Queue.end(inbox)
            }
          }),
        )

      return ThreadExecution.of({
        submit,
        cancel,
        status: (id, revision) =>
          attempts.has(id)
            ? 'Running'
            : held.has(id) || (revision !== undefined && failed.get(id) === revision)
              ? 'Failed'
              : undefined,
      })
    }),
  )

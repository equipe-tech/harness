import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, ThreadId } from '@harness/contracts/ids'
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
import type { Cause } from 'effect'
import { Context, Deferred, Effect, Exit, FileSystem, Layer, Option } from 'effect'

type RunStatus = 'Running' | 'Failed'

type Attempt = {
  readonly request: SubmitThreadInput
  readonly accepted: Deferred.Deferred<InputId, WorkspaceError>
}

export class ThreadExecution extends Context.Service<
  ThreadExecution,
  {
    readonly submit: (request: SubmitThreadInput) => Effect.Effect<InputId, WorkspaceError>
    readonly status: (id: ThreadId, revision?: number) => RunStatus | undefined
  }
>()('@harness/server/ThreadExecution') {
  static readonly readOnly = Layer.succeed(ThreadExecution, {
    submit: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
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
      const failed = new Map<ThreadId, number>()

      const run = (attempt: Attempt) =>
        Effect.gen(function* () {
          const { request, accepted } = attempt
          const found = yield* readStoredThread(database, request.id)

          if (Option.isNone(found)) {
            return yield* new WorkspaceError({ reason: 'NotFound' })
          }

          const prior = yield* savedReceipt(database, request)

          if (Option.isSome(prior)) {
            return yield* Deferred.succeed(accepted, prior.value)
          }

          const thread = found.value

          const cwd = yield* fs
            .stat(thread.cwd)
            .pipe(Effect.mapError(() => new WorkspaceError({ reason: 'InvalidSettings' })))

          if (cwd.type !== 'Directory') {
            return yield* new WorkspaceError({ reason: 'InvalidSettings' })
          }

          yield* Effect.gen(function* () {
            const settings = yield* configuration(thread)

            yield* Effect.gen(function* () {
              const loop = yield* AgentLoop
              const id = yield* loop.submit(request.id, request.text, 'Interrupt', request.inputId)

              failed.delete(request.id)

              yield* Deferred.succeed(accepted, id)

              yield* loop.run(request.id)
            }).pipe(
              Effect.provide(
                harnessRuntimeLayer(database, thread.cwd, settings).pipe(
                  Layer.provide(Layer.succeedContext(tools)),
                ),
              ),
            )
          }).pipe(Effect.provide(providers(thread.cwd)))
        })

      const submit = (request: SubmitThreadInput) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const current = attempts.get(request.id)

            if (current) {
              if (
                current.request.inputId === request.inputId &&
                current.request.text === request.text
              ) {
                return yield* restore(Deferred.await(current.accepted))
              }

              const saved = yield* savedReceipt(database, request)

              if (Option.isSome(saved)) {
                return saved.value
              }

              return yield* new WorkspaceError({ reason: 'Busy' })
            }

            const accepted = yield* Deferred.make<InputId, WorkspaceError>()
            const attempt = { request, accepted }

            attempts.set(request.id, attempt)

            yield* withThreadLock(database, request.id, run(attempt)).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.onExit((exit) =>
                Effect.gen(function* () {
                  attempts.delete(request.id)

                  if (Exit.isFailure(exit)) {
                    if (yield* Deferred.isDone(accepted)) {
                      const events = yield* savedEvents(database, request.id).pipe(
                        Effect.orElseSucceed(() => []),
                      )

                      failed.set(request.id, events.at(-1)?.sequence ?? 0)

                      return
                    }

                    yield* Deferred.fail(accepted, rejection(exit.cause))
                  }
                }),
              ),
              Effect.exit,
              Effect.interruptible,
              Effect.forkIn(scope),
            )

            return yield* restore(Deferred.await(accepted))
          }),
        )

      return ThreadExecution.of({
        submit,
        status: (id, revision) =>
          attempts.has(id)
            ? 'Running'
            : revision !== undefined && failed.get(id) === revision
              ? 'Failed'
              : undefined,
      })
    }),
  )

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
} from '@harness/thread-runtime/thread-runtime'
import type { StoredThread } from '@harness/thread-runtime/thread-runtime'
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
    readonly status: (id: ThreadId) => RunStatus | undefined
  }
>()('@harness/server/ThreadExecution') {
  static readonly readOnly = Layer.succeed(ThreadExecution, {
    submit: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    status: () => undefined,
  })
}

const acceptedBefore = (request: SubmitThreadInput) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const events = yield* store.read(request.id)

    return events.find((event) => event._tag === 'InputQueued' && event.inputId === request.inputId)
  })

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
      const attempts = new Map<ThreadId, Attempt>()
      const failed = new Set<ThreadId>()

      const run = (attempt: Attempt) =>
        Effect.gen(function* () {
          const { request, accepted } = attempt
          const found = yield* readStoredThread(database, request.id)

          if (Option.isNone(found)) {
            return yield* new WorkspaceError({ reason: 'NotFound' })
          }

          const prior = yield* acceptedBefore(request).pipe(
            Effect.provide(ThreadStore.sqlite(database)),
          )

          if (prior?._tag === 'InputQueued') {
            if (prior.text !== request.text) {
              return yield* new WorkspaceError({ reason: 'InvalidInput' })
            }

            return yield* Deferred.succeed(accepted, request.inputId)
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
            }).pipe(Effect.provide(harnessRuntimeLayer(database, thread.cwd, settings)))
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
                      failed.add(request.id)

                      return
                    }

                    const failure = exit.cause.reasons.find((reason) => reason._tag === 'Fail')
                    const error = failure?.error
                    let response = new WorkspaceError({ reason: 'Unavailable' })

                    if (error instanceof WorkspaceError) {
                      response = error
                    }

                    if (
                      error &&
                      typeof error === 'object' &&
                      '_tag' in error &&
                      error._tag === 'ThreadLockError' &&
                      error.reason === 'Busy'
                    ) {
                      response = new WorkspaceError({ reason: 'Busy' })
                    }

                    yield* Deferred.fail(accepted, response)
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
        status: (id) => (attempts.has(id) ? 'Running' : failed.has(id) ? 'Failed' : undefined),
      })
    }),
  )

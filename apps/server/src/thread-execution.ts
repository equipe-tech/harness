import { AgentLoop } from '@harness/agent-loop/agent-loop'
import type { ModelProvider } from '@harness/agent-loop/model-provider'
import { cancelSavedRun } from '@harness/agent-loop/run-cancellation'
import { matchInput, sameAttachmentIds } from '@harness/agent-loop/thread-input'
import { activeRun, submittedInput } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { ThreadSettingsError, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SubmitThreadInput, UpdateThreadSettings } from '@harness/contracts/workspace-rpc'
import {
  harnessRuntimeLayer,
  readStoredThread,
  runtimeConfiguration,
  ThreadCatalog,
  threadCatalogLayer,
  trackThreadRun,
  withThreadLock,
  workToolServices,
} from '@harness/thread-runtime/thread-runtime'
import type { StoredThread } from '@harness/thread-runtime/thread-runtime'
import { resolveModelSettings, sameThreadSettings } from '@harness/thread-runtime/thread-settings'
import { Cause, Context, Deferred, Effect, Exit, FileSystem, Layer, Option, Queue } from 'effect'

import { attachmentRejection, threadAttachments } from './thread-attachments.ts'

type Attempt = {
  readonly request: SubmitThreadInput
  readonly accepted: Deferred.Deferred<InputId, WorkspaceError>
}

export class ThreadExecution extends Context.Service<
  ThreadExecution,
  ReturnType<typeof threadAttachments> & {
    readonly submit: (request: SubmitThreadInput) => Effect.Effect<InputId, WorkspaceError>
    readonly cancel: (id: ThreadId, runId: RunId) => Effect.Effect<void, WorkspaceError>
    readonly updateSettings: (
      request: UpdateThreadSettings,
    ) => Effect.Effect<void, WorkspaceError | ThreadSettingsError>
  }
>()('@harness/server/ThreadExecution') {
  static readonly readOnly = Layer.succeed(ThreadExecution, {
    uploadAttachment: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    getAttachment: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    validateAttachments: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    submit: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    cancel: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    updateSettings: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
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

    const prior = submittedInput(events, request.inputId)

    if (prior === undefined) {
      return Option.none<{ readonly inputId: InputId; readonly resumesAnswer: boolean }>()
    }

    if (!matchInput(prior, request.text, request.attachmentIds ?? [])) {
      return yield* new WorkspaceError({ reason: 'InvalidInput' })
    }

    const last = events.at(-1)

    const resumesAnswer =
      prior._tag === 'QuestionAnswered' &&
      last?._tag === 'ToolCallFinished' &&
      last.sequence === prior.sequence + 1

    return Option.some({ inputId: prior.inputId, resumesAnswer })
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
  resolveModelSettings(thread).pipe(
    Effect.map((selection) => runtimeConfiguration({ ...thread, ...selection })),
    Effect.mapError(() => new WorkspaceError({ reason: 'InvalidSettings' })),
  )

const invalidSelectionReasons = {
  model: 'InvalidModel',
  thinking: 'InvalidThinking',
  speed: 'InvalidSpeed',
} as const

const pausedRunHold = '5 minutes'

const unavailable = () => new WorkspaceError({ reason: 'Unavailable' })

const cancelRun = (id: ThreadId, runId: RunId) =>
  Effect.flatMap(AgentLoop, (loop) => loop.cancel(id, runId)).pipe(Effect.mapError(unavailable))

const cancelledAfter = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) => {
  const receipt = submittedInput(events, inputId)

  return (
    receipt !== undefined &&
    events.some((event) => event._tag === 'RunCancelled' && event.sequence > receipt.sequence)
  )
}

const cancelled = (events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  events.some((event) => event._tag === 'RunCancelled' && event.runId === runId)

const storedThread = (database: string, id: ThreadId) =>
  readStoredThread(database, id).pipe(Effect.mapError(unavailable))

export const threadExecutionLayer = <E>(
  database: string,
  providers: (cwd: string) => Layer.Layer<ModelProvider, E>,
  catalogLayer = threadCatalogLayer(database),
) =>
  Layer.effect(
    ThreadExecution,
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      const fs = yield* FileSystem.FileSystem
      const tools = yield* Layer.build(workToolServices(database))

      const attempts = new Map<ThreadId, Attempt>()
      const paused = new Map<ThreadId, Queue.Queue<Attempt, Cause.Done>>()
      const owners = new Map<ThreadId, (runId: RunId) => Effect.Effect<void, WorkspaceError>>()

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

          const loop = yield* AgentLoop

          if (Option.isSome(prior)) {
            yield* Deferred.succeed(accepted, prior.value.inputId)

            if (prior.value.resumesAnswer) {
              yield* loop.run(request.id)
            }

            return
          }

          const id = yield* loop
            .submit(request.id, request.text, 'Interrupt', request.inputId, request.attachmentIds)
            .pipe(
              Effect.catchTags({
                InputIdConflict: () => Effect.fail(new WorkspaceError({ reason: 'InvalidInput' })),
                AttachmentError: (error) => Effect.fail(attachmentRejection(error)),
              }),
            )

          yield* Deferred.succeed(accepted, id)

          yield* loop.run(request.id)
        })

      const settle = (
        current: Attempt,
        exit: Exit.Exit<unknown, unknown>,
        inbox: Queue.Queue<Attempt, Cause.Done>,
        previouslyPaused: boolean,
      ) =>
        Effect.gen(function* () {
          const { request, accepted } = current

          if (Exit.isSuccess(exit)) {
            return false
          }

          const rejected = !(yield* Deferred.isDone(accepted))

          const saved =
            !rejected || previouslyPaused
              ? yield* savedEvents(database, request.id).pipe(Effect.orElseSucceed(() => []))
              : []

          const retain = !cancelledAfter(saved, request.inputId) && Option.isSome(activeRun(saved))

          if (retain) {
            paused.set(request.id, inbox)

            attempts.delete(request.id)
          }

          if (rejected) {
            yield* Deferred.fail(accepted, rejection(exit.cause))
          }

          return retain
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
            const retain = yield* trackThreadRun(
              database,
              id,
              attempt(current).pipe(
                Effect.provideContext(context),
                Effect.exit,
                Effect.flatMap((exit) => settle(current, exit, inbox, current !== first)),
              ),
            ).pipe(
              Effect.catchTag('ThreadLockError', () =>
                Effect.gen(function* () {
                  if (attempts.get(id) === current) {
                    attempts.delete(id)
                  }

                  yield* Deferred.fail(current.accepted, unavailable())

                  return false
                }),
              ),
            )

            if (!retain) {
              return current
            }

            const next = yield* Queue.take(inbox).pipe(
              Effect.timeoutOption(pausedRunHold),
              Effect.catchIf(Cause.isDone, () => Effect.succeed(undefined)),
            )

            paused.delete(id)

            if (next === undefined) {
              return
            }

            const queued = Option.isSome(next) ? next : yield* Queue.poll(inbox)

            if (Option.isNone(queued)) {
              return
            }

            current = queued.value
          }
        }).pipe(Effect.scoped, Effect.ensuring(Effect.sync(() => owners.delete(first.request.id))))

      const start = (current: Attempt) =>
        withThreadLock(database, current.request.id, own(current)).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              if (Exit.isFailure(exit) && !(yield* Deferred.isDone(current.accepted))) {
                yield* Deferred.fail(current.accepted, rejection(exit.cause))
              }

              const finished = Exit.isSuccess(exit) ? exit.value : current

              if (attempts.get(current.request.id) === finished) {
                attempts.delete(current.request.id)
              }
            }),
          ),
          Effect.exit,
          Effect.interruptible,
          Effect.forkIn(scope),
        )

      const schedule = (next: Attempt) => {
        const { id } = next.request
        const inbox = paused.get(id)

        attempts.set(id, next)

        return inbox !== undefined && Queue.offerUnsafe(inbox, next)
          ? Effect.void
          : Effect.asVoid(start(next))
      }

      const submit = (request: SubmitThreadInput) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            if (Option.isNone(yield* storedThread(database, request.id))) {
              return yield* new WorkspaceError({ reason: 'NotFound' })
            }

            const saved = yield* savedReceipt(database, request)

            const current = attempts.get(request.id)

            if (Option.isSome(saved) && (!saved.value.resumesAnswer || current)) {
              return saved.value.inputId
            }

            if (current) {
              if (current.request.inputId !== request.inputId) {
                return yield* new WorkspaceError({ reason: 'Busy' })
              }

              if (
                current.request.text !== request.text ||
                !sameAttachmentIds(current.request.attachmentIds, request.attachmentIds)
              ) {
                return yield* new WorkspaceError({ reason: 'InvalidInput' })
              }

              return yield* restore(Deferred.await(current.accepted))
            }

            const accepted = yield* Deferred.make<InputId, WorkspaceError>()

            yield* schedule({ request, accepted })

            return Option.isSome(saved)
              ? saved.value.inputId
              : yield* restore(Deferred.await(accepted))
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

              return
            }

            yield* owner(runId)

            const events = yield* savedEvents(database, id).pipe(Effect.mapError(unavailable))

            if (!cancelled(events, runId)) {
              return
            }

            const inbox = paused.get(id)

            if (inbox !== undefined) {
              yield* Queue.end(inbox)
            }
          }),
        )

      const updateSettings = ({ id, ...selection }: UpdateThreadSettings) =>
        Effect.gen(function* () {
          const catalog = yield* ThreadCatalog
          const saved = yield* catalog.find(id)

          if (Option.isNone(saved)) {
            return yield* new WorkspaceError({ reason: 'NotFound' })
          }

          if (sameThreadSettings(saved.value, selection)) {
            return
          }

          const { cwd } = saved.value

          yield* withThreadLock(
            database,
            id,
            Effect.gen(function* () {
              yield* catalog.ensureSettingsEditable(id)

              const provider = yield* Layer.build(providers(cwd)).pipe(Effect.mapError(unavailable))

              const chosen = yield* resolveModelSettings(selection).pipe(
                Effect.provideContext(provider),
              )

              yield* catalog.updateSettings(id, chosen)
            }).pipe(Effect.scoped),
          ).pipe(
            Effect.catchTag('ThreadLockError', ({ reason }) =>
              reason === 'Busy'
                ? catalog
                    .ensureSettingsEditable(id)
                    .pipe(Effect.andThen(Effect.fail(new WorkspaceError({ reason: 'Busy' }))))
                : Effect.fail(unavailable()),
            ),
          )
        }).pipe(
          Effect.provide(catalogLayer),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.mapError((error) => {
            switch (error._tag) {
              case 'WorkspaceError':
                return error
              case 'ThreadSettingsOpenRun':
                return new ThreadSettingsError({ reason: 'OpenRun' })
              case 'InvalidModelSelection':
                return new ThreadSettingsError({ reason: invalidSelectionReasons[error.field] })
              default:
                return unavailable()
            }
          }),
        )

      return ThreadExecution.of({
        ...threadAttachments(database, fs),
        submit,
        cancel,
        updateSettings,
      })
    }),
  )

import { homedir } from 'node:os'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import type { ModelProvider } from '@harness/agent-loop/model-provider'
import { serverDatabase } from '@harness/agent-loop/thread-database'
import { activeRun } from '@harness/agent-loop/thread-projections'
import { runIsObserved } from '@harness/agent-loop/thread-status'
import type { Tool } from '@harness/agent-loop/tool-registry'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { Mention } from '@harness/contracts/mention'
import type { ThreadSettingsError, UpdateThreadSettings } from '@harness/contracts/thread-settings'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type {
  ContinueWithModel,
  FollowThread,
  SetQuotaResume,
  SubmitThreadInput,
  ThreadOutput,
} from '@harness/contracts/workspace-rpc'
import type { RunObserver } from '@harness/thread-runtime/run-observation'
import {
  threadCatalogLayer,
  trackThreadRun,
  withThreadLock,
} from '@harness/thread-runtime/thread-runtime'
import type { CommandSessions } from '@harness/tools/command-sessions'
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Queue,
  Stream,
  SubscriptionRef,
} from 'effect'

import { makeBackgroundCompletions } from './background-completions.ts'
import type { CheckoutAccess } from './checkout-access.ts'
import { makeDelegatedTasks } from './delegated-tasks.ts'
import { makeQuotaResumes } from './quota-resume.ts'
import type { QuotaSources } from './quota-resume.ts'
import { threadAttachments } from './thread-attachments.ts'
import {
  cancelledBy,
  clientInputRejection,
  clientSubmission,
  confirmProgress,
  isAnswered,
  joinAttempt,
  makeContinuations,
  needsAttempt,
  reject,
  rejection,
  runAttempt,
  savedEvents,
  savedReceipt,
  storedThread,
  submitReply,
  threadOf,
} from './thread-attempt.ts'
import type { Attempt, InputOptions } from './thread-attempt.ts'
import { makeThreadCancellation } from './thread-cancellation.ts'
import type { RunOwner } from './thread-cancellation.ts'
import { makeThreadChanges } from './thread-changes.ts'
import type { ThreadChanges } from './thread-changes.ts'
import { makeThreadEnvironment } from './thread-environment.ts'
import { makeTitleObserver } from './thread-naming.ts'
import type { automaticThreadTitle } from './thread-naming.ts'
import { makeThreadOutputs } from './thread-outputs.ts'
import type { ThreadTail } from './thread-outputs.ts'
import { threadSettingsUpdate } from './thread-settings-update.ts'
import { unavailable } from './workspace-unavailable.ts'

export class ThreadExecution extends Context.Service<
  ThreadExecution,
  ReturnType<typeof threadAttachments> & {
    readonly changes: ThreadChanges
    readonly background?: CommandSessions['Service']['background']
    readonly checkout: CheckoutAccess
    readonly tail: (id: ThreadId) => ThreadTail | undefined
    readonly acceptedInput: (request: SubmitThreadInput) => Effect.Effect<boolean, WorkspaceError>
    readonly submit: (
      request: SubmitThreadInput,
      mentions?: ReadonlyArray<Mention>,
    ) => Effect.Effect<InputId, WorkspaceError>
    readonly submitReply: (
      request: SubmitThreadInput,
      reopen: Effect.Effect<void, WorkspaceError>,
    ) => ReturnType<typeof submitReply>
    readonly cancel: (id: ThreadId, runId: RunId) => Effect.Effect<void, WorkspaceError>
    readonly setQuotaResume: (request: SetQuotaResume) => Effect.Effect<void, WorkspaceError>
    readonly continueWithModel: (request: ContinueWithModel) => Effect.Effect<void, WorkspaceError>
    readonly cancelInput: (id: ThreadId, inputId: InputId) => Effect.Effect<void, WorkspaceError>
    readonly follow: (request: FollowThread) => Stream.Stream<ThreadOutput, WorkspaceError>
    readonly updateSettings: (
      request: UpdateThreadSettings,
    ) => Effect.Effect<void, WorkspaceError | ThreadSettingsError>
    readonly closeCommandSessions: (ids: ReadonlyArray<ThreadId>) => Effect.Effect<void>
    readonly withIdleCheckout: CommandSessions['Service']['withIdleCheckout']
    readonly activeRuns: Effect.Effect<number>
    readonly working: Stream.Stream<boolean>
  }
>()('@harness/server/ThreadExecution') {
  static readonly readOnly = Layer.succeed(ThreadExecution, {
    changes: makeThreadChanges(),
    checkout: {
      use: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
      reserveSwitch: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    },
    tail: () => undefined,
    uploadAttachment: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    validateSubmission: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    acceptedInput: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    submit: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    submitReply: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    cancel: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    setQuotaResume: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    continueWithModel: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    cancelInput: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    follow: () => Stream.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    updateSettings: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    closeCommandSessions: () => Effect.void,
    withIdleCheckout: () => Effect.succeedNone,
    activeRuns: Effect.succeed(0),
    working: Stream.make(false),
  })
}

const pausedRunHold = '5 minutes'

export const threadExecutionLayer = <E>(
  database: string,
  providers: (cwd: string) => Layer.Layer<ModelProvider, E>,
  catalogLayer = threadCatalogLayer(database),
  home = homedir(),
  titleOnHandoff?: ReturnType<typeof automaticThreadTitle>,
  renameBranch?: Tool,
  quota?: QuotaSources,
) =>
  Layer.effect(
    ThreadExecution,
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      const fs = yield* FileSystem.FileSystem

      const attempts = new Map<ThreadId, Attempt>()
      const paused = new Map<ThreadId, Queue.Queue<Attempt, Cause.Done>>()
      const owners = new Map<ThreadId, RunOwner>()
      const wakes = new Set<ThreadId>()
      const outputs = makeThreadOutputs()
      const storage = yield* serverDatabase(database)
      const changes = makeThreadChanges(yield* Clock.currentTimeMillis, storage?.subscribeHistory)
      const observeTitle = yield* makeTitleObserver(changes, titleOnHandoff)
      const attempt = runAttempt(database, fs, home)
      const executions = yield* SubscriptionRef.make(0)

      const counted = <A, E, R>(execution: Effect.Effect<A, E, R>) =>
        Effect.acquireUseRelease(
          SubscriptionRef.update(executions, (count) => count + 1),
          () => execution,
          () => SubscriptionRef.update(executions, (count) => count - 1),
        )

      const observe: RunObserver['Service'] = (output) => {
        if (output._tag === 'InputHandoff') {
          observeTitle(output)

          return
        }

        outputs.observe(output)

        if (output._tag === 'EventAppended') {
          confirmProgress(attempts.get(output.threadId), output.event)
        }

        if (output._tag === 'EventAppended' && output.event._tag === 'TaskFinished') {
          tasks.taskFinished(output.threadId, output.event.runId)
        }

        if (output._tag !== 'TextClosed') {
          changes.publish(output.threadId, output._tag === 'TextDelta' ? 'Text' : 'Durable')
        }
      }

      const ownershipChanged = (id: ThreadId) => {
        outputs.ownershipChanged(id, attempts.has(id))

        changes.publish(id, 'Durable')

        completions.wake(id)
      }

      const environment = yield* makeThreadEnvironment(database, providers, observe, renameBranch)

      const settle = (
        current: Attempt,
        exit: Exit.Exit<unknown, unknown>,
        inbox: Queue.Queue<Attempt, Cause.Done> | undefined,
        previouslyPaused: boolean,
      ) =>
        Effect.gen(function* () {
          const id = threadOf(current)

          if (Exit.isSuccess(exit)) {
            return false
          }

          const rejected = !(yield* isAnswered(current))

          const saved =
            inbox !== undefined && (!rejected || previouslyPaused)
              ? yield* savedEvents(database, id).pipe(Effect.orElseSucceed(() => []))
              : []

          const retain =
            inbox !== undefined && !cancelledBy(current, saved) && Option.isSome(activeRun(saved))

          if (retain) {
            paused.set(id, inbox)

            attempts.delete(id)

            ownershipChanged(id)
          }

          if (rejected) {
            yield* reject(current, rejection(exit.cause))
          }

          return retain
        })

      const own = (first: Attempt) =>
        Effect.gen(function* () {
          const id = threadOf(first)
          const found = yield* storedThread(database, id)

          if (Option.isNone(found)) {
            return yield* new WorkspaceError({ reason: 'NotFound' })
          }

          const context = yield* environment.runtime(found.value)
          const loop = Context.get(context, AgentLoop)

          const inbox =
            found.value.coordinator === null
              ? yield* Queue.unbounded<Attempt, Cause.Done>()
              : undefined

          let current = first

          owners.set(id, {
            cancel: (runId) => loop.cancel(id, runId).pipe(Effect.mapError(unavailable)),
            cancelInput: (inputId) =>
              loop.cancelInput(id, inputId).pipe(Effect.mapError(unavailable)),
            withdrawInput: (inputId) =>
              loop.withdrawInput(id, inputId).pipe(Effect.mapError(unavailable)),
          })

          while (true) {
            const retain = yield* trackThreadRun(
              database,
              id,
              attempt(current, found.value).pipe(
                Effect.provideContext(context),
                Effect.exit,
                Effect.flatMap((exit) => settle(current, exit, inbox, current !== first)),
                counted,
              ),
            ).pipe(
              Effect.catchTag('ThreadLockError', () =>
                Effect.gen(function* () {
                  if (attempts.get(id) === current) {
                    attempts.delete(id)
                  }

                  yield* reject(current, unavailable())

                  return false
                }),
              ),
            )

            yield* tasks.wake

            if (!retain || inbox === undefined) {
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
        }).pipe(Effect.scoped, Effect.ensuring(Effect.sync(() => owners.delete(threadOf(first)))))

      const start = (current: Attempt): Effect.Effect<void> => {
        const id = threadOf(current)

        return withThreadLock(database, id, own(current)).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              if (Exit.isFailure(exit) && !(yield* isAnswered(current))) {
                yield* reject(current, rejection(exit.cause))
              }

              const finished = Exit.isSuccess(exit) ? exit.value : current

              if (attempts.get(id) === finished) {
                attempts.delete(id)
              }

              yield* tasks.wake

              if (wakes.delete(id)) {
                yield* resume(id)
              }

              ownershipChanged(id)
            }),
          ),
          Effect.exit,
          Effect.interruptible,
          Effect.forkIn(scope),
          Effect.asVoid,
        )
      }

      const schedule = (next: Attempt) => {
        const id = threadOf(next)
        const inbox = paused.get(id)

        attempts.set(id, next)

        return inbox !== undefined && Queue.offerUnsafe(inbox, next) ? Effect.void : start(next)
      }

      const { continuation, resume } = makeContinuations(schedule, attempts, wakes)

      const submit = (
        request: SubmitThreadInput,
        account?: string,
        mentions?: ReadonlyArray<Mention>,
        options: InputOptions = {},
      ) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const thread = yield* storedThread(database, request.id)

            if (Option.isNone(thread)) {
              return yield* new WorkspaceError({ reason: 'NotFound' })
            }

            const saved = yield* savedReceipt(database, request)

            const current = attempts.get(request.id)

            if (Option.isSome(saved) && !needsAttempt(saved.value, thread.value, current)) {
              return { inputId: saved.value.inputId, started: false }
            }

            if (current) {
              const inputId = yield* restore(joinAttempt(current, request))

              return { inputId, started: false }
            }

            const accepted = Deferred.makeUnsafe<InputId, WorkspaceError>()

            yield* schedule({ _tag: 'Input', request, account, mentions, ...options, accepted })

            const inputId =
              Option.isSome(saved) && saved.value.resume === 'Answer'
                ? saved.value.inputId
                : yield* restore(Deferred.await(accepted))

            return { inputId, started: true }
          }),
        )

      const { cancelRun, cancelInput, withdrawInput } = makeThreadCancellation({
        database,
        fs,
        owner: (id) => owners.get(id),
        isRunning: (id) => attempts.has(id),
        pausedInbox: (id) => paused.get(id),
        ownershipChanged,
      })

      const completions = yield* makeBackgroundCompletions(database, environment.background, {
        owned: (id) => attempts.has(id) || owners.has(id),
        submit,
        changes,
      })

      const tasks = yield* makeDelegatedTasks(database, catalogLayer, {
        submit: (request, account) =>
          Effect.map(submit(request, account), ({ inputId }) => inputId),
        resume,
        cancel: cancelRun,
        cancelInput,
        withdrawInput: (id, inputId) =>
          withdrawInput(id, inputId).pipe(
            Effect.tap(() => Effect.sync(() => changes.publish(id, 'Durable'))),
          ),
        isRunning: (id) => attempts.has(id),
      })

      const follow = ({ id, after, resume: resumes }: FollowThread) =>
        outputs.follow({
          id,
          after,
          events: savedEvents(database, id).pipe(Effect.mapError(unavailable)),
          isOwned: (history) => runIsObserved(history, attempts.has(id)),
          start: Effect.gen(function* () {
            const found = yield* storedThread(database, id)

            if (Option.isNone(found)) {
              return yield* new WorkspaceError({ reason: 'NotFound' })
            }

            if (resumes && clientInputRejection(found) === undefined && !attempts.has(id)) {
              yield* environment.workingDirectory(found.value)

              yield* Effect.suspend(() =>
                attempts.has(id) ? Effect.void : Effect.flatMap(continuation(id), Deferred.await),
              )
            }
          }),
        })

      yield* Effect.forkIn(tasks.watch, scope, { startImmediately: true })

      const updateSettings = threadSettingsUpdate(database, providers, catalogLayer, fs)

      const quotaResumes = yield* makeQuotaResumes(database, quota, {
        changes,
        busy: (id) => attempts.has(id),
        continuation,
        cancel: tasks.cancel,
        resume,
        updateSettings,
        submit: (request, model) => submit(request, undefined, undefined, { model }),
      })

      const submitFromClient = clientSubmission(database, quotaResumes.holds, submit)

      return ThreadExecution.of({
        ...threadAttachments(database, fs),
        checkout: environment.checkout,
        background: environment.background,
        changes,
        tail: outputs.tail,
        acceptedInput: (request) =>
          savedReceipt(database, request).pipe(
            Effect.map((receipt) => Option.isSome(receipt) && receipt.value.resume === undefined),
          ),
        submit: (request, mentions) =>
          Effect.map(submitFromClient(request, mentions), ({ inputId }) => inputId),
        submitReply: (request, reopen) =>
          submitReply(database, request, reopen, submitFromClient(request)),
        cancel: tasks.cancel,
        setQuotaResume: quotaResumes.set,
        continueWithModel: quotaResumes.continueWith,
        cancelInput: tasks.cancelInput,
        follow,
        updateSettings,
        closeCommandSessions: environment.closeCommandSessions,
        withIdleCheckout: environment.withIdleCheckout,
        activeRuns: SubscriptionRef.get(executions),
        working: SubscriptionRef.changes(executions).pipe(
          Stream.map((count) => count > 0),
          Stream.changes,
        ),
      })
    }),
  )

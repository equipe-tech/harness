import { homedir } from 'node:os'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import type { ModelProvider } from '@harness/agent-loop/model-provider'
import { ReaderPriority, serverDatabase } from '@harness/agent-loop/thread-database'
import { activeRun } from '@harness/agent-loop/thread-projections'
import { runIsObserved } from '@harness/agent-loop/thread-status'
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
import { threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import type { RuntimeLoop, trackThreadRun } from '@harness/thread-runtime/thread-runtime'
import type { CommandSessions } from '@harness/tools/command-sessions'
import {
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
} from 'effect'
import type { Cause } from 'effect'

import { makeBackgroundCompletions } from './background-completions.ts'
import type { CheckoutAccess } from './checkout-access.ts'
import { makeDelegatedTasks } from './delegated-tasks.ts'
import { makeExecutionCount } from './execution-count.ts'
import { makeOwnerTurns } from './owner-turns.ts'
import { makePausedRunHolds } from './paused-run-holds.ts'
import { makeQuotaResumes } from './quota-resume.ts'
import type { QuotaSources } from './quota-resume.ts'
import { admitAttempt } from './thread-admission.ts'
import type { AttemptAdmission } from './thread-admission.ts'
import { threadAttachments } from './thread-attachments.ts'
import {
  attemptReads,
  cancelledBy,
  clientInputRejection,
  confirmProgress,
  isAnswered,
  makeContinuations,
  reject,
  rejection,
  runAttempt,
  savedEvents,
  savedReceipt,
  storedThread,
  threadOf,
} from './thread-attempt.ts'
import type { Attempt } from './thread-attempt.ts'
import { makeThreadCancellation } from './thread-cancellation.ts'
import type { RunOwner } from './thread-cancellation.ts'
import { makeThreadChanges } from './thread-changes.ts'
import type { ThreadChanges } from './thread-changes.ts'
import { makeThreadClaims, ownClaimed } from './thread-claims.ts'
import { makeThreadEnvironment } from './thread-environment.ts'
import { makeTitleObserver } from './thread-naming.ts'
import type { automaticThreadTitle } from './thread-naming.ts'
import { makeThreadOutputs } from './thread-outputs.ts'
import type { ThreadTail } from './thread-outputs.ts'
import { threadSettingsUpdate } from './thread-settings-update.ts'
import { makeThreadSubmissions } from './thread-submission.ts'
import type { Reservation, Submitted } from './thread-submission.ts'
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
    ) => Effect.Effect<Submitted, WorkspaceError>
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

export const threadExecutionLayer = <E>(
  database: string,
  providers: (cwd: string) => Layer.Layer<ModelProvider, E>,
  catalogLayer = threadCatalogLayer(database),
  home = homedir(),
  titleOnHandoff?: ReturnType<typeof automaticThreadTitle>,
  runtimeLoop?: RuntimeLoop,
  quota?: QuotaSources,
  trackOverride?: typeof trackThreadRun,
) =>
  Layer.effect(
    ThreadExecution,
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      const fs = yield* FileSystem.FileSystem

      const attempts = new Map<ThreadId, Attempt>()
      const turns = makeOwnerTurns()
      const pauses = makePausedRunHolds<Attempt>()
      const owners = new Map<ThreadId, RunOwner & Pick<AttemptAdmission, 'untitledFrom'>>()
      const wakes = new Set<ThreadId>()
      const outputs = makeThreadOutputs()
      const storage = yield* serverDatabase(database)
      const changes = makeThreadChanges(yield* Clock.currentTimeMillis, storage?.subscribeHistory)
      const titles = titleOnHandoff !== undefined
      const observeTitle = yield* makeTitleObserver(changes, titleOnHandoff)
      const attempt = runAttempt(database, fs, home)
      const { counted, activeRuns, working } = yield* makeExecutionCount(storage)

      const observe: RunObserver['Service'] = (output) => {
        if (output._tag === 'InputHandoff') {
          observeTitle(output, owners.get(output.threadId)?.untitledFrom)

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

      const environment = yield* makeThreadEnvironment(database, providers, observe, runtimeLoop)

      const track: typeof environment.locks.trackThreadRun = trackOverride
        ? (id, run) => trackOverride(database, id, run)
        : environment.locks.trackThreadRun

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
            pauses.hold(id, inbox)

            attempts.delete(id)

            ownershipChanged(id)
          }

          if (rejected) {
            yield* reject(current, rejection(exit.cause))
          }

          return retain
        })

      const drop = (current: Attempt) =>
        Effect.suspend(() => {
          if (attempts.get(threadOf(current)) === current) {
            attempts.delete(threadOf(current))
          }

          return reject(current, unavailable())
        })

      const prepare = Effect.fnUntraced(function* (first: Attempt, reserved?: Reservation) {
        const admitted = reserved?.admission ?? (yield* admitAttempt(database, first, titles))

        if (Option.isNone(admitted.thread)) {
          return yield* new WorkspaceError({ reason: 'NotFound' })
        }

        const thread = admitted.thread.value

        const context = yield* environment.runtime(thread, admitted.coverage, reserved?.inspection)

        environment.remember(threadOf(first), thread.cwd)

        return { admitted, thread, context }
      })

      const own = (first: Attempt, reserved?: Reservation) =>
        Effect.gen(function* () {
          const id = threadOf(first)
          const { admitted, thread, context } = yield* prepare(first, reserved)
          const { tail, untitledFrom } = admitted
          const loop = Context.get(context, AgentLoop)

          const inbox =
            thread.coordinator === null ? yield* Queue.unbounded<Attempt, Cause.Done>() : undefined

          if (inbox !== undefined) {
            yield* Effect.addFinalizer(() =>
              Effect.flatMap(pauses.abandon(id, inbox), (stranded) =>
                Effect.forEach(stranded, drop, { discard: true }),
              ),
            )
          }

          let current = first

          const command = <A, E>(operation: Effect.Effect<A, E>) =>
            Effect.suspend(() => {
              tail.discard()

              return operation
            })

          owners.set(id, {
            untitledFrom,
            cancel: (runId) => command(loop.cancel(id, runId)),
            cancelInput: (inputId) => command(loop.cancelInput(id, inputId)),
            withdrawInput: (inputId) => command(loop.withdrawInput(id, inputId)),
          })

          while (true) {
            const retain = yield* track(
              id,
              attempt(current, thread, current === first ? admitted : undefined).pipe(
                Effect.provideContext(context),
                Effect.exit,
                Effect.flatMap((exit) => settle(current, exit, inbox, current !== first)),
                attemptReads(current),
                counted(id),
              ),
            ).pipe(Effect.catchTag('ThreadLockError', () => Effect.as(drop(current), false)))

            yield* tasks.wake

            if (!retain || inbox === undefined) {
              return current
            }

            const next = yield* pauses.next(id, inbox)

            if (Option.isNone(next)) {
              return
            }

            current = next.value
          }
        }).pipe(Effect.scoped, Effect.ensuring(Effect.sync(() => owners.delete(threadOf(first)))))

      const start = (current: Attempt, reservation?: Reservation): Effect.Effect<void> => {
        const id = threadOf(current)

        const owned = reservation
          ? ownClaimed(id, reservation.claim, own(current, reservation))
          : turns.withTurn(id, environment.locks.withThreadLock(id, own(current)))

        return owned.pipe(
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
          attemptReads(current),
          Effect.provideService(ReaderPriority, 'Thread'),
          Effect.forkIn(scope, { startImmediately: reservation !== undefined }),
          Effect.map((fiber) => reservation?.claim.handOver(fiber)),
        )
      }

      const schedule = (next: Attempt, reservation?: Reservation) => {
        const id = threadOf(next)
        const inbox = pauses.inbox(id)

        attempts.set(id, next)

        return inbox !== undefined && Queue.offerUnsafe(inbox, next)
          ? Effect.void
          : start(next, reservation)
      }

      const { continuation, resume } = makeContinuations(schedule, attempts, wakes)

      const claimThread = makeThreadClaims({
        storage,
        turns,
        locks: environment.locks,
        hasAttempt: (id) => attempts.has(id),
      })

      const { submit, forClients } = makeThreadSubmissions({
        database,
        attempts,
        titles,
        claimThread,
        inspect: environment.inspect,
        schedule,
      })

      const { cancelRun, cancelInput, withdrawInput } = makeThreadCancellation({
        database,
        fs,
        owner: (id) => owners.get(id),
        isRunning: (id) => attempts.has(id),
        pausedInbox: pauses.inbox,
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
          events: savedEvents(database, id, after).pipe(Effect.mapError(unavailable)),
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

      const clients = forClients(quotaResumes.holds)

      const command = Effect.provideService(ReaderPriority, 'Command')
      const cancel = Effect.provideService(ReaderPriority, 'Cancel')

      return ThreadExecution.of({
        ...threadAttachments(database, fs),
        checkout: environment.checkout,
        background: environment.background,
        changes,
        tail: outputs.tail,
        acceptedInput: (request) =>
          savedReceipt(database, request).pipe(
            command,
            Effect.map((receipt) => Option.isSome(receipt) && receipt.value.resume === undefined),
          ),
        submit: (request, mentions) =>
          clients.submit(request, mentions).pipe(
            command,
            Effect.map(({ inputId }) => inputId),
          ),
        submitReply: (request, reopen) => command(clients.submitReply(request, reopen)),
        cancel: (id, runId) => cancel(tasks.cancel(id, runId)),
        setQuotaResume: quotaResumes.set,
        continueWithModel: quotaResumes.continueWith,
        cancelInput: (id, inputId) => cancel(tasks.cancelInput(id, inputId)),
        follow,
        updateSettings,
        closeCommandSessions: environment.closeCommandSessions,
        withIdleCheckout: environment.withIdleCheckout,
        activeRuns,
        working,
      })
    }),
  )

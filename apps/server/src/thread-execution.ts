import { homedir } from 'node:os'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import type { ModelProvider } from '@harness/agent-loop/model-provider'
import type { RunTarget } from '@harness/agent-loop/run-cancellation'
import type { ThreadCoordination } from '@harness/agent-loop/thread-coordination'
import { ReaderPriority, serverDatabase } from '@harness/agent-loop/thread-database'
import type { Submission } from '@harness/agent-loop/thread-input'
import type { InputId, ThreadId } from '@harness/contracts/ids'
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
import { isWorker, ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import type {
  InheritanceSummary,
  RuntimeLoop,
  SavedThread,
  ThreadAuthority,
  ThreadOwner,
} from '@harness/thread-runtime/thread-runtime'
import type { CommandSessions } from '@harness/tools/command-sessions'
import {
  Clock,
  Context,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Queue,
  RcMap,
  Semaphore,
} from 'effect'
import type { Cause, Stream } from 'effect'

import { makeAgentWake, makeAgentSubmissions, pauseFailedWait } from './agent-delivery.ts'
import type { AgentDelivery, NoticeDelivery } from './agent-delivery.ts'
import { makeBackgroundCompletions } from './background-completions.ts'
import { makeDelegatedTasks } from './delegated-tasks.ts'
import { makeExecutionCount } from './execution-count.ts'
import { RunHolds } from './interrupted-runs.ts'
import { makePausedRunHolds } from './paused-run-holds.ts'
import { makeQuotaResumes } from './quota-resume.ts'
import type { QuotaSources } from './quota-resume.ts'
import { readOnlyExecution } from './read-only-execution.ts'
import { makeRequestWaitCancellation } from './request-wait-cancellation.ts'
import { threadAttachments } from './thread-attachments.ts'
import {
  attemptReads,
  pauseFailedRetry,
  prepareAttempt,
  refusesWait,
  runAttempt,
  savedReceipt,
  submitReply,
  threadOf,
} from './thread-attempt.ts'
import type { Attempt } from './thread-attempt.ts'
import { cancelAgentWork, makeThreadCancellation, registerRunOwner } from './thread-cancellation.ts'
import type { RunOwner } from './thread-cancellation.ts'
import { makeThreadChanges } from './thread-changes.ts'
import type { ThreadChanges } from './thread-changes.ts'
import { makeContinuations } from './thread-continuations.ts'
import { makeThreadEnvironment } from './thread-environment.ts'
import type { EnvironmentAccess } from './thread-environment.ts'
import { makeThreadFollow } from './thread-follow.ts'
import { makeSteering } from './thread-input-delivery.ts'
import { residentThread } from './thread-lookup.ts'
import { makeTitleObserver } from './thread-naming.ts'
import type { automaticThreadTitle } from './thread-naming.ts'
import { executionObserver, makeThreadOutputs } from './thread-outputs.ts'
import type { ThreadTail } from './thread-outputs.ts'
import { threadSettingsUpdate } from './thread-settings-update.ts'
import { makeThreadStop } from './thread-stop.ts'
import { clientSubmission, makeSubmission } from './thread-submission.ts'
import { makeThreadTurns } from './thread-turns.ts'
import { verifyCheckout } from './thread-watches.ts'
import type { WorktreeReclaim } from './worktree-reclaim.ts'

export class ThreadExecution extends Context.Service<
  ThreadExecution,
  ReturnType<typeof threadAttachments> &
    AgentDelivery &
    NoticeDelivery &
    EnvironmentAccess & {
      readonly changes: ThreadChanges
      readonly tail: (id: ThreadId) => ThreadTail | undefined
      readonly signalCommitted?: ReturnType<typeof makeThreadOutputs>['signalCommitted']
      readonly acceptedInput: (request: SubmitThreadInput) => Effect.Effect<boolean, WorkspaceError>
      readonly submit: (
        request: SubmitThreadInput,
        mentions?: ReadonlyArray<Mention>,
        options?: Pick<Submission, 'deferred'>,
      ) => Effect.Effect<InputId, WorkspaceError>
      readonly signalRead: (id: ThreadId) => Effect.Effect<void>
      readonly submitReply: (
        request: SubmitThreadInput,
        reopen: Parameters<typeof submitReply>[3],
      ) => ReturnType<typeof submitReply>
      readonly cancel: (id: ThreadId, target: RunTarget) => Effect.Effect<void, WorkspaceError>
      readonly stop: ReturnType<typeof makeThreadStop>['stop']
      readonly stopMember: ReturnType<typeof makeThreadStop>['stopMember']
      readonly setQuotaResume: (request: SetQuotaResume) => Effect.Effect<void, WorkspaceError>
      readonly continueWithModel: (
        request: ContinueWithModel,
      ) => Effect.Effect<void, WorkspaceError>
      readonly resumeBelowLimit: (id: ThreadId) => Effect.Effect<void, WorkspaceError>
      readonly cancelInput: (id: ThreadId, inputId: InputId) => Effect.Effect<void, WorkspaceError>
      readonly follow: (request: FollowThread) => Stream.Stream<ThreadOutput, WorkspaceError>
      readonly updateSettings: (
        request: UpdateThreadSettings,
      ) => Effect.Effect<void, WorkspaceError | ThreadSettingsError>
      readonly commandIds: CommandSessions['Service']['sessionIds']
      readonly closeCommandSessions: (ids: ReadonlyArray<ThreadId>) => Effect.Effect<void>
      readonly releaseTaskWorktrees: (coordinator: ThreadId) => Effect.Effect<void>
      readonly summarizeInheritance: (
        id: ThreadId,
        thread: Pick<SavedThread, 'inherited'>,
      ) => Effect.Effect<InheritanceSummary | undefined, WorkspaceError>
      readonly releasePausedRun: (id: ThreadId) => Effect.Effect<void>
      readonly continueRun: (id: ThreadId, awaits?: 'Message') => Effect.Effect<void>
      readonly inTurn: Effect.Success<typeof makeThreadTurns>
      readonly withIdleCheckout: CommandSessions['Service']['withIdleCheckout']
      readonly activeRuns: Effect.Effect<number>
      readonly working: Stream.Stream<boolean>
    }
>()('@harness/server/ThreadExecution') {
  static readonly readOnly = Layer.succeed(ThreadExecution, readOnlyExecution)
}

export const threadExecutionLayer = <E>(
  database: string,
  authority: ThreadAuthority,
  providers: (cwd: string) => Layer.Layer<ModelProvider, E>,
  catalogLayer = threadCatalogLayer(database),
  home = homedir(),
  titleOnHandoff?: ReturnType<typeof automaticThreadTitle>,
  runtimeLoop?: RuntimeLoop,
  quota?: QuotaSources,
  recovery?: WorktreeReclaim['Service']['recovery'],
  coordination?: ThreadCoordination['Service'],
) =>
  Layer.effect(
    ThreadExecution,
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      const { held } = yield* RunHolds
      const fs = yield* FileSystem.FileSystem

      const attempts = new Map<ThreadId, Attempt>()
      const ownerTurns = yield* RcMap.make({ lookup: (_id: ThreadId) => Semaphore.make(1) })
      const owners = new Map<ThreadId, RunOwner>()
      const outputs = makeThreadOutputs()
      const storage = yield* serverDatabase(database)
      const changes = makeThreadChanges(yield* Clock.currentTimeMillis, storage?.subscribeHistory)
      const observeTitle = yield* makeTitleObserver(changes, titleOnHandoff)
      const threads = yield* Layer.build(catalogLayer).pipe(Effect.orDie)
      const catalog = Context.get(threads, ThreadCatalog)
      const openCatalog = Layer.succeedContext(threads)
      const stored = residentThread(catalog)
      const attempt = runAttempt(database, fs, home, stored)
      const { counted, activeRuns, working } = yield* makeExecutionCount

      const observer = executionObserver(outputs, changes, attempts, observeTitle, (id, runId) =>
        tasks.taskFinished(id, runId),
      )

      const ownershipChanged = (id: ThreadId) => {
        observer.ownershipChanged(id)

        completions.wake(id)

        environment.watches.released(id)
      }

      const environment = yield* makeThreadEnvironment(
        database,
        providers,
        observer.observe,
        {
          settled: (id) => completions.recover(id),
          changed: (id) => {
            changes.publish(id, 'Durable')

            changes.recheckBoard({ thread: id })
          },
          verify: (id) => (recovery ? verifyCheckout(database, recovery, id) : Effect.void),
        },
        home,
        runtimeLoop,
        openCatalog,
        coordination,
      )

      const checkDirectory = recovery?.ensure ?? environment.workingDirectory
      const rememberDirectory = recovery?.observe ?? (() => Effect.void)

      const pauses = makePausedRunHolds(database, attempts, ownershipChanged, changes.finishReview)

      const own = (id: ThreadId, owner: { current: Attempt }, lease: ThreadOwner) =>
        Effect.gen(function* () {
          const first = owner.current
          const found = yield* stored(id)

          if (Option.isNone(found)) {
            return yield* new WorkspaceError({ reason: 'NotFound' })
          }

          const thread = { ...found.value, id }

          if (!(yield* prepareAttempt(database, thread, first, checkDirectory(thread)))) {
            return
          }

          const context = yield* environment.runtime(thread)
          const loop = Context.get(context, AgentLoop)

          const inbox = isWorker(thread) ? undefined : yield* Queue.unbounded<Attempt, Cause.Done>()

          if (inbox !== undefined) {
            yield* Effect.addFinalizer(() => pauses.abandon(id, inbox))
          }

          yield* registerRunOwner(owners, id, loop)

          while (true) {
            const { current } = owner

            const run = attempt(current, thread).pipe(
              Effect.provideContext(context),
              Effect.exit,
              Effect.flatMap((exit) => pauses.settle(current, exit, inbox, current !== first)),
            )

            const retain = yield* lease
              .trackRun(
                (current === first ? Effect.void : checkDirectory(thread)).pipe(
                  Effect.andThen(run),
                  attemptReads(current),
                  counted,
                ),
              )
              .pipe(
                Effect.catchTag('ThreadLockError', () => Effect.as(pauses.drop(current), false)),
              )

            yield* tasks.wake

            yield* rememberDirectory(thread)

            if (!retain || inbox === undefined) {
              return
            }

            const next = yield* pauses.next(id, inbox)

            if (Option.isNone(next)) {
              return
            }

            owner.current = next.value
          }
        }).pipe(
          Effect.tapError((error) => {
            const { current } = owner

            if (
              current._tag === 'Input' &&
              current.request.continuation &&
              !Deferred.isDoneUnsafe(current.accepted)
            ) {
              return pauseFailedRetry(database, current.request, error)
            }

            return current._tag === 'Continuation' &&
              current.agentWait &&
              refusesWait(current, error)
              ? pauseFailedWait(database, id, error, current.agentWait)
              : Effect.void
          }),
          Effect.scoped,
        )

      const start = (first: Attempt): Effect.Effect<void> => {
        const id = threadOf(first)
        const owner = { current: first }

        return RcMap.get(ownerTurns, id).pipe(
          Effect.flatMap((turn) =>
            turn.withPermit(authority.withOwnership(id, (lease) => own(id, owner, lease))),
          ),
          Effect.scoped,
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              yield* pauses.finish(owner.current, exit)

              yield* tasks.wake

              yield* wake(id)

              ownershipChanged(id)
            }),
          ),
          Effect.exit,
          Effect.interruptible,
          attemptReads(first),
          Effect.provideService(ReaderPriority, 'Thread'),
          Effect.forkIn(scope),
          Effect.asVoid,
        )
      }

      const schedule = (next: Attempt) => {
        const id = threadOf(next)
        const inbox = pauses.inbox(id)

        attempts.set(id, next)

        return inbox !== undefined && Queue.offerUnsafe(inbox, next) ? Effect.void : start(next)
      }

      const { continuation, resume, wake } = makeContinuations(schedule, attempts)

      const submit = makeSubmission(database, stored, attempts, schedule)

      const { stopMember, cancelRun, cancelInput, withdrawInput, cancelAgent, queueNotice } =
        makeThreadCancellation({
          database,
          read: catalog.read,
          authority,
          owner: (id) => owners.get(id),
          isRunning: (id) => attempts.has(id),
          pausedInbox: pauses.inbox,
          ownershipChanged: (id) => {
            ownershipChanged(id)

            changes.recheckBoard({ thread: id, invitations: true })
          },
        })

      const cancelRequestWaits = makeRequestWaitCancellation(database, {
        authority,
        background: environment.background,
        watches: environment.watches,
        wake: (id) => completions.wake(id),
        changes,
      })

      const agentBusy = (id: ThreadId) => attempts.has(id) || owners.has(id)

      const withdraw = (id: ThreadId, inputId: InputId) =>
        withdrawInput(id, inputId).pipe(
          Effect.tap(() => Effect.sync(() => changes.publish(id, 'Durable'))),
        )

      const completions = yield* makeBackgroundCompletions(database, environment.background, {
        teamPlanning: coordination?.openTeam !== undefined,
        stored,
        authority,
        owned: agentBusy,
        roomReleased: (room) => environment.watches.rooms.released(room),
        submit,
        withdraw,
        changes,
      })

      yield* Effect.forkIn(environment.watches.resume, scope)

      const tasks = yield* makeDelegatedTasks(
        database,
        openCatalog,
        {
          submit: (request, account) =>
            Effect.map(submit(request, account), ({ inputId }) => inputId),
          resume,
          cancel: cancelRun,
          cancelInput,
          withdrawInput: withdraw,
          isRunning: (id) => attempts.has(id),
          attemptOf: (id) => attempts.get(id),
          checkouts: environment.taskWorktrees,
        },
        stored,
        coordination?.openTeam !== undefined,
      )

      const follow = makeThreadFollow({
        database,
        stored,
        outputs,
        attempts,
        workingDirectory: checkDirectory,
        continuation,
      })

      yield* Effect.forkIn(tasks.watch, scope, { startImmediately: true })

      const updateSettings = threadSettingsUpdate(authority, providers, openCatalog, fs)

      const quotaResumes = yield* makeQuotaResumes(database, quota, {
        stored,
        authority,
        recovery,
        changes,
        busy: (id) => attempts.has(id),
        teamLimit: coordination?.teamLimit,
        continuation,
        cancel: tasks.cancel,
        resume,
        updateSettings,
        submit: (request, model) => submit(request, undefined, undefined, { model }),
      })

      const submissions = yield* Semaphore.make(64)

      const submitFromClient = clientSubmission(
        stored,
        quotaResumes.holds,
        submit,
        makeSteering(owners, fs, home),
        submissions,
      )

      const command = Effect.provideService(ReaderPriority, 'Command')
      const cancel = Effect.provideService(ReaderPriority, 'Cancel')
      const cancelWork = cancelAgentWork(cancelAgent, cancelRequestWaits, tasks)

      return ThreadExecution.of({
        ...threadAttachments(database, fs),
        checkout: environment.checkout,
        background: environment.background,
        watches: environment.watches,
        terminals: environment.terminals,
        remoteCommands: environment.remoteCommands,
        changes,
        tail: outputs.tail,
        signalCommitted: outputs.signalCommitted,
        agentBusy,
        ...makeAgentSubmissions(agentBusy, schedule),
        resumeAgent: makeAgentWake(
          held,
          agentBusy,
          (id) => !!pauses.inbox(id),
          (id, wake) => Effect.flatMap(continuation(id, undefined, wake), Deferred.await),
        ),
        cancelAgent: (...args) => cancel(cancelWork(...args)),
        signalRead: (id) => Effect.suspend(() => owners.get(id)?.signalRead ?? tasks.wake),
        queueNotice: (id, notice, guard) =>
          command(queueNotice(id, notice, guard, RcMap.get(ownerTurns, id))).pipe(
            Effect.tap(() => tasks.wake),
          ),
        acceptedInput: (request) =>
          savedReceipt(database, request).pipe(
            command,
            Effect.map((receipt) => Option.isSome(receipt) && receipt.value.resume === undefined),
          ),
        submit: (request, mentions, options) =>
          submitFromClient(request, mentions, options).pipe(
            command,
            Effect.map(({ inputId }) => inputId),
          ),
        submitReply: (request, reopen) =>
          command(
            submitReply(database, stored, request, reopen, submitFromClient(request), submissions),
          ),
        cancel: (id, runId) => cancel(tasks.cancel(id, runId)),
        inTurn: yield* makeThreadTurns,
        ...makeThreadStop({
          catalog,
          authority,
          stopMember,
          isRunning: (id) => attempts.has(id),
          cancel: (id, runId) => cancel(tasks.cancel(id, runId)),
        }),
        setQuotaResume: quotaResumes.set,
        continueWithModel: quotaResumes.continueWith,
        resumeBelowLimit: quotaResumes.resumeBelowLimit,
        cancelInput: (id, inputId) => cancel(tasks.cancelInput(id, inputId)),
        follow,
        updateSettings,
        commandIds: environment.commandIds,
        closeCommandSessions: environment.closeCommandSessions,
        releaseTaskWorktrees: environment.taskWorktrees.release,
        summarizeInheritance: environment.summarizeInheritance,
        releasePausedRun: pauses.release,
        continueRun: resume,
        withIdleCheckout: environment.withIdleCheckout,
        activeRuns,
        working,
      })
    }),
  )

import { homedir } from 'node:os'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import type { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ThreadCoordination } from '@harness/agent-loop/thread-coordination'
import { ReaderPriority, serverDatabase } from '@harness/agent-loop/thread-database'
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
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import type {
  RuntimeLoop,
  ThreadAuthority,
  ThreadOwner,
} from '@harness/thread-runtime/thread-runtime'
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
  RcMap,
  Semaphore,
  Stream,
} from 'effect'
import type { Cause } from 'effect'

import { makeAgentSubmissions, pauseFailedWait, readOnlyDelivery } from './agent-delivery.ts'
import type { AgentDelivery, NoticeDelivery } from './agent-delivery.ts'
import { makeBackgroundCompletions } from './background-completions.ts'
import { makeDelegatedTasks } from './delegated-tasks.ts'
import { makeExecutionCount } from './execution-count.ts'
import { makePausedRunHolds } from './paused-run-holds.ts'
import { makeQuotaResumes } from './quota-resume.ts'
import type { QuotaSources } from './quota-resume.ts'
import { makeRemoteCommands } from './remote-commands.ts'
import { makeRequestWaitCancellation } from './request-wait-cancellation.ts'
import { threadAttachments } from './thread-attachments.ts'
import {
  attemptReads,
  isAnswered,
  makeContinuations,
  prepareAttempt,
  reject,
  rejection,
  runAttempt,
  savedReceipt,
  submitReply,
  threadOf,
} from './thread-attempt.ts'
import type { Attempt } from './thread-attempt.ts'
import { makeThreadCancellation, registerRunOwner } from './thread-cancellation.ts'
import type { RunOwner } from './thread-cancellation.ts'
import { makeThreadChanges } from './thread-changes.ts'
import type { ThreadChanges } from './thread-changes.ts'
import { makeThreadEnvironment } from './thread-environment.ts'
import type { EnvironmentAccess } from './thread-environment.ts'
import { makeThreadFollow } from './thread-follow.ts'
import { residentThread } from './thread-lookup.ts'
import { makeTitleObserver } from './thread-naming.ts'
import type { automaticThreadTitle } from './thread-naming.ts'
import { executionObserver, makeThreadOutputs } from './thread-outputs.ts'
import type { ThreadTail } from './thread-outputs.ts'
import { threadSettingsUpdate } from './thread-settings-update.ts'
import { clientSubmission, makeSubmission } from './thread-submission.ts'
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
      readonly continueWithModel: (
        request: ContinueWithModel,
      ) => Effect.Effect<void, WorkspaceError>
      readonly cancelInput: (id: ThreadId, inputId: InputId) => Effect.Effect<void, WorkspaceError>
      readonly follow: (request: FollowThread) => Stream.Stream<ThreadOutput, WorkspaceError>
      readonly updateSettings: (
        request: UpdateThreadSettings,
      ) => Effect.Effect<void, WorkspaceError | ThreadSettingsError>
      readonly closeCommandSessions: (ids: ReadonlyArray<ThreadId>) => Effect.Effect<void>
      readonly releaseTaskWorktrees?: (coordinator: ThreadId) => Effect.Effect<void>
      readonly withIdleCheckout: CommandSessions['Service']['withIdleCheckout']
      readonly activeRuns: Effect.Effect<number>
      readonly working: Stream.Stream<boolean>
    }
>()('@harness/server/ThreadExecution') {
  static readonly readOnly = Layer.succeed(ThreadExecution, {
    changes: makeThreadChanges(),
    remoteCommands: makeRemoteCommands(),
    checkout: {
      use: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
      reserveSwitch: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    },
    ...readOnlyDelivery,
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

      const observe = executionObserver(outputs, changes, attempts, observeTitle, (id, runId) =>
        tasks.taskFinished(id, runId),
      )

      const ownershipChanged = (id: ThreadId) => {
        outputs.ownershipChanged(id, attempts.has(id))

        changes.publish(id, 'Durable')

        completions.wake(id)

        environment.watches.released(id)
      }

      const environment = yield* makeThreadEnvironment(
        database,
        providers,
        observe,
        {
          settled: (id) => completions.recover(id),
          changed: (id) => changes.publish(id, 'Durable'),
          verify: (id) => (recovery ? verifyCheckout(database, recovery, id) : Effect.void),
        },
        home,
        runtimeLoop,
        openCatalog,
        coordination,
      )

      const checkDirectory = recovery?.ensure ?? environment.workingDirectory
      const rememberDirectory = recovery?.observe ?? (() => Effect.void)

      const pauses = makePausedRunHolds(database, attempts, ownershipChanged)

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

          const inbox =
            thread.coordinator === null ? yield* Queue.unbounded<Attempt, Cause.Done>() : undefined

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

            return current._tag === 'Continuation' &&
              current.agentWait &&
              !Deferred.isDoneUnsafe(current.started) &&
              error instanceof WorkspaceError &&
              error.reason !== 'Busy' &&
              error.reason !== 'Unavailable' &&
              error.reason !== 'NotFound' &&
              error.reason !== 'Archived'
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
              const { current } = owner

              if (attempts.get(id) === current) {
                attempts.delete(id)
              }

              if (Exit.isFailure(exit) && !(yield* isAnswered(current))) {
                yield* reject(current, rejection(exit.cause))
              }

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

      const { cancelRun, cancelInput, withdrawInput, cancelAgent, queueNotice } =
        makeThreadCancellation({
          database,
          read: catalog.read,
          authority,
          owner: (id) => owners.get(id),
          isRunning: (id) => attempts.has(id),
          pausedInbox: pauses.inbox,
          ownershipChanged,
        })

      const cancelRequestWaits = makeRequestWaitCancellation(database, {
        authority,
        background: environment.background,
        watches: environment.watches,
        changes,
      })

      const agentBusy = (id: ThreadId) => attempts.has(id) || owners.has(id)

      const completions = yield* makeBackgroundCompletions(database, environment.background, {
        stored,
        authority,
        owned: agentBusy,
        submit,
        withdraw: (id, inputId) =>
          withdrawInput(id, inputId).pipe(
            Effect.tap(() => Effect.sync(() => changes.publish(id, 'Durable'))),
          ),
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
          withdrawInput: (id, inputId) =>
            withdrawInput(id, inputId).pipe(
              Effect.tap(() => Effect.sync(() => changes.publish(id, 'Durable'))),
            ),
          isRunning: (id) => attempts.has(id),
          attemptOf: (id) => attempts.get(id),
          checkouts: environment.taskWorktrees,
        },
        stored,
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
        continuation,
        cancel: tasks.cancel,
        resume,
        updateSettings,
        submit: (request, model) => submit(request, undefined, undefined, { model }),
      })

      const submitFromClient = clientSubmission(stored, quotaResumes.holds, submit)
      const submissions = yield* Semaphore.make(64)

      const command = Effect.provideService(ReaderPriority, 'Command')
      const cancel = Effect.provideService(ReaderPriority, 'Cancel')

      return ThreadExecution.of({
        ...threadAttachments(database, fs),
        checkout: environment.checkout,
        background: environment.background,
        watches: environment.watches,
        terminals: environment.terminals,
        remoteCommands: environment.remoteCommands,
        changes,
        tail: outputs.tail,
        agentBusy,
        ...makeAgentSubmissions(agentBusy, schedule),
        resumeAgent: (id, wake = 'Pending') =>
          Effect.suspend(() =>
            agentBusy(id) || pauses.inbox(id)
              ? Effect.void
              : Effect.flatMap(continuation(id, undefined, wake), Deferred.await),
          ),
        cancelAgent: (id, inputId, requester) =>
          cancel(
            Effect.gen(function* () {
              const result = yield* cancelAgent(id, { inputId, requester })

              if (result === 'denied') {
                return yield* new WorkspaceError({ reason: 'Unauthorized' })
              }

              if (result === 'unchanged' && requester && !requester.queuedOnly) {
                return yield* cancelRequestWaits(id, inputId, requester.source)
              }

              if (typeof result === 'string') {
                return result
              }

              tasks.taskFinished(id, result.runId)

              yield* tasks.wake

              return 'cancelled' as const
            }),
          ),
        queueNotice: (id, notice, guard) =>
          command(queueNotice(id, notice, guard, RcMap.get(ownerTurns, id))).pipe(
            Effect.tap(() => tasks.wake),
          ),
        acceptedInput: (request) =>
          savedReceipt(database, request).pipe(
            command,
            Effect.map((receipt) => Option.isSome(receipt) && receipt.value.resume === undefined),
          ),
        submit: (request, mentions) =>
          submitFromClient(request, mentions).pipe(
            command,
            Semaphore.withPermit(submissions),
            Effect.map(({ inputId }) => inputId),
          ),
        submitReply: (request, reopen) =>
          command(
            submitReply(database, stored, request, reopen, submitFromClient(request), submissions),
          ),
        cancel: (id, runId) => cancel(tasks.cancel(id, runId)),
        setQuotaResume: quotaResumes.set,
        continueWithModel: quotaResumes.continueWith,
        cancelInput: (id, inputId) => cancel(tasks.cancelInput(id, inputId)),
        follow,
        updateSettings,
        closeCommandSessions: environment.closeCommandSessions,
        releaseTaskWorktrees: environment.taskWorktrees.release,
        withIdleCheckout: environment.withIdleCheckout,
        activeRuns,
        working,
      })
    }),
  )

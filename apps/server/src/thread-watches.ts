import { activeWatchLimit, savedWaits, savedWatches } from '@harness/agent-loop/background-waits'
import type { PendingWatch } from '@harness/agent-loop/background-waits'
import { threadDatabaseReader, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { CommandLog, CommandSummary } from '@harness/contracts/background-command'
import type { ThreadId } from '@harness/contracts/ids'
import type {
  CheckTarget,
  PullRequestReading,
  PullRequestWait,
  ThreadWatch,
  WatchOutcome,
  WatchReport,
} from '@harness/contracts/thread-watch'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CommandSessions } from '@harness/tools/command-sessions'
import { ThreadWatches } from '@harness/tools/watch-tool'
import type { ActiveWatch, StartWatch } from '@harness/tools/watch-tool'
import {
  Clock,
  Deferred,
  Effect,
  FiberMap,
  FiberSet,
  Option,
  Schedule,
  Semaphore,
  Struct,
} from 'effect'
import { SqlClient } from 'effect/sql'

import { checkDelay, checkLog, conclude, isBroken } from './check-watch.ts'
import type { CheckOutcome, LastCheck } from './check-watch.ts'
import { knownPullRequest } from './pull-request-judgment.ts'
import { awaitPullRequest, readingLog, readingOf, waitName } from './pull-request-wait.ts'
import type { PullRequestFeed } from './pull-request-wait.ts'
import { storedThread } from './thread-attempt.ts'
import type { WorktreeReclaim } from './worktree-reclaim.ts'

type CheckoutRecovery = WorktreeReclaim['Service']['recovery']

const second = 1000
const checkTimeout = 60 * second
const concurrentChecks = 4
const defaultInterval = 60

type Check = CommandSessions['Service']['check']

type Active = PendingWatch & {
  readonly last?: LastCheck
  readonly reading?: PullRequestReading
}

type StartCheck = Extract<StartWatch, { readonly kind: 'check' }>

type StartPullRequest = Extract<StartWatch, { readonly kind: 'pullRequest' }>

type Prepared = Pick<PendingWatch, 'name'> & {
  readonly target: ThreadWatch['target']
  readonly reading?: PullRequestReading
}

export type WatchHost = {
  readonly settled: (thread: ThreadId) => void
  readonly changed: (thread: ThreadId) => void
  readonly verify: (thread: ThreadId) => Effect.Effect<void, WorkspaceError>
}

type Listener = (thread: ThreadId, id: number) => void

const activeWatch = ({ id, name, watch, last, reading }: Active): ActiveWatch => {
  const { target } = watch
  const deadline = new Date(watch.deadline).toISOString()

  return target.kind === 'check'
    ? {
        id,
        name,
        command: target.command,
        interval: target.interval,
        deadline,
        ...(last?.exitCode !== undefined && { lastExitCode: last.exitCode }),
      }
    : {
        id,
        name,
        deadline,
        pullRequest: Struct.omit(reading ?? readingOf(target), ['failedChecks']),
        ...(target.until === 'merged' && {
          blockers: target.known.blockers.map(({ kind }) => kind),
        }),
      }
}

const summary = ({ id, name, watch }: Active): CommandSummary => ({
  id,
  name,
  completion: 'resume',
  status: 'running',
  startedAt: watch.startedAt,
  watch: true,
  ...(watch.target.kind === 'pullRequest' && {
    pullRequest: Struct.pick(watch.target, ['owner', 'name', 'number']),
  }),
})

const watchLog = ({ watch: { target }, last, reading }: Active): CommandLog =>
  target.kind === 'check'
    ? { command: target.command, output: last ? checkLog(last) : '', truncated: false }
    : { output: readingLog(reading ?? readingOf(target)), truncated: false }

const savedStore =
  (access: typeof threadDatabaseReader | typeof threadDatabaseWriter, database: string) =>
  <A, E>(use: (saved: ReturnType<typeof savedWatches>) => Effect.Effect<A, E>) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => use(savedWatches(sql))).pipe(
      Effect.provide(access(database)),
    )

const checkOutcome = ({
  exitCode,
  output,
  pullRequest,
}: Partial<CheckOutcome> & Pick<WatchReport, 'pullRequest'> = {}) => ({
  ...(pullRequest ? { pullRequest } : { output: output ?? '' }),
  ...(exitCode !== undefined && { exitCode }),
})

const activeOutcome = ({ watch: { target }, last, reading }: Active) =>
  target.kind === 'check' ? checkOutcome(last) : { pullRequest: reading ?? readingOf(target) }

const endedWatch = (database: string, thread: ThreadId, id: number) =>
  Effect.gen(function* () {
    const rows = yield* savedWaits(yield* SqlClient.SqlClient).read(thread)
    const saved = rows.find((row) => row.id === id)?.watch?.outcome

    if (saved) {
      return { state: saved.result, ...checkOutcome(saved) }
    }

    const events = yield* ThreadStore.use((store) => store.read(thread))

    const report = events
      .flatMap((event) => (event._tag === 'InputQueued' ? (event.background ?? []) : []))
      .find((entry) => entry.id === id)

    return report?.watch
      ? { state: report.watch.result, ...checkOutcome({ ...report, ...report.watch }) }
      : undefined
  }).pipe(
    Effect.provide([ThreadStore.sqlite(database), threadDatabaseReader(database)]),
    Effect.mapError(() => new ToolFailure({ message: 'Could not read the watch.' })),
  )

export const verifyCheckout = (
  database: string,
  recovery: Pick<CheckoutRecovery, 'inspect'>,
  id: ThreadId,
) =>
  Effect.gen(function* () {
    const thread = yield* storedThread(database, id)

    if (Option.isNone(thread)) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }

    const { failure } = yield* recovery.inspect({ ...thread.value, id })

    if (failure !== null) {
      return yield* new WorkspaceError({ reason: failure })
    }
  })

const verified = (host: WatchHost, thread: ThreadId) =>
  Effect.mapError(
    host.verify(thread),
    ({ reason }) => new ToolFailure({ message: `The saved checkout cannot be used (${reason}).` }),
  )

const full = () =>
  new ToolFailure({ message: `This thread already has ${activeWatchLimit} active watches.` })

const unsaved = () => new ToolFailure({ message: 'Could not save the watch.' })

export const makeThreadWatches = (database: string, check: Check, host: WatchHost) =>
  Effect.gen(function* () {
    const polls = yield* FiberMap.make<number>()
    const fork = yield* FiberSet.makeRuntime()
    const permits = yield* Semaphore.make(concurrentChecks)
    const active = new Map<number, Active>()
    const starting = new Set<{ readonly thread: ThreadId }>()
    const listeners = new Set<Listener>()
    const feeds = yield* Deferred.make<PullRequestFeed>()

    const store = savedStore(threadDatabaseWriter, database)
    const reader = savedStore(threadDatabaseReader, database)

    const notify = (thread: ThreadId, id: number) => {
      for (const listener of listeners) {
        listener(thread, id)
      }
    }

    const forget = (thread: ThreadId, id: number) => {
      if (active.delete(id)) {
        notify(thread, id)
      }
    }

    const runOnce = ({ threadId, cwd }: PendingWatch, { command }: CheckTarget) =>
      check(command, cwd, { verify: verified(host, threadId) }).pipe(
        Effect.timeoutOption(checkTimeout),
        Effect.map(
          Option.getOrElse((): CheckOutcome => ({
            output: 'The check did not exit within 60 seconds.',
          })),
        ),
        Effect.catch(({ message }) => Effect.succeed<CheckOutcome>({ output: message })),
        (once) => permits.withPermit(once),
      )

    const progress = (watch: Active) => {
      active.set(watch.id, watch)

      notify(watch.threadId, watch.id)
    }

    const finish = Effect.fnUntraced(function* (
      { threadId, id }: PendingWatch,
      outcome: WatchOutcome,
    ) {
      yield* store((saved) => saved.settle(threadId, id, outcome))

      forget(threadId, id)

      host.settled(threadId)
    })

    const waitForPullRequest = (watch: PendingWatch, target: PullRequestWait, since: number) =>
      awaitPullRequest(
        feeds,
        { thread: watch.threadId, target, since, deadline: watch.watch.deadline },
        (reading) => progress({ ...watch, reading }),
      ).pipe(Effect.flatMap((outcome) => finish(watch, outcome)))

    const poll = Effect.fnUntraced(function* (thread: ThreadId, id: number, since: number) {
      let failures = 0

      while (true) {
        const found = yield* reader((saved) => saved.find(thread, id))

        if (Option.isNone(found)) {
          return forget(thread, id)
        }

        const { watch } = found.value
        const { target } = watch

        if (target.kind === 'pullRequest') {
          return yield* waitForPullRequest(found.value, target, since)
        }

        const last = yield* runOnce(found.value, target)
        const now = yield* Clock.currentTimeMillis

        failures = isBroken(last) ? failures + 1 : 0

        const result = conclude(last, failures, now >= watch.deadline)

        if (result !== undefined) {
          return yield* finish(found.value, { ...last, result, finishedAt: now })
        }

        progress({ ...found.value, last: { ...last, at: now } })

        yield* Effect.sleep(checkDelay({ ...watch, target }, failures, now))
      }
    })

    const follow = (watch: Active, since: number) =>
      Effect.suspend(() => {
        progress(watch)

        return FiberMap.run(
          polls,
          watch.id,
          poll(watch.threadId, watch.id, since).pipe(
            Effect.tapError((error) =>
              Effect.logWarning('Could not read a watch.', { id: watch.threadId, error }),
            ),
            Effect.retry(Schedule.spaced('30 seconds')),
          ),
        )
      })

    const followAll = (watches: ReadonlyArray<PendingWatch>) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.forEach(watches, (watch) => follow(watch, now), { discard: true }),
      )

    const prepareCheck = Effect.fnUntraced(function* (
      { command, name, kind, interval = defaultInterval }: StartCheck,
      workingDirectory: string,
    ): Effect.fn.Return<Prepared, ToolFailure> {
      const syntax = yield* check(command, workingDirectory, { syntaxOnly: true })

      if (syntax.exitCode !== 0) {
        return yield* new ToolFailure({ message: `Invalid check command: ${syntax.output}` })
      }

      return { name: name.trim(), target: { kind, command, interval } }
    })

    const preparePullRequest = Effect.fnUntraced(function* (
      request: StartPullRequest,
      thread: ThreadId,
    ): Effect.fn.Return<Prepared, ToolFailure> {
      const feed = yield* Deferred.await(feeds).pipe(
        Effect.timeoutOrElse({
          duration: '10 seconds',
          orElse: () => new ToolFailure({ message: 'Pull requests are not available.' }),
        }),
      )

      const pullRequest = yield* feed.find(thread, request)
      const { kind, until } = request

      const target = {
        kind,
        until,
        ...Struct.pick(pullRequest, ['owner', 'name', 'number']),
        known: knownPullRequest(pullRequest),
      }

      const { hold } = feed.read(target, yield* Clock.currentTimeMillis)

      return { name: waitName(target), target, reading: readingOf(target, pullRequest, hold) }
    })

    const list = (thread: ThreadId) =>
      Array.from(active.values()).filter(({ threadId }) => threadId === thread)

    const admitted = <A>(thread: ThreadId, prepare: Effect.Effect<A, ToolFailure>) => {
      const slot = { thread }

      return Effect.acquireUseRelease(
        Effect.suspend(() => {
          const others = [...starting].filter((entry) => entry.thread === thread)

          return list(thread).length + others.length < activeWatchLimit
            ? Effect.sync(() => starting.add(slot))
            : full()
        }),
        () => prepare,
        () => Effect.sync(() => starting.delete(slot)),
      )
    }

    const start: ThreadWatches['Service']['start'] = Effect.fnUntraced(function* (
      request,
      { threadId, runId, workingDirectory },
    ) {
      const startedAt = yield* Clock.currentTimeMillis

      const { target, name, reading } = yield* admitted(
        threadId,
        request.kind === 'check'
          ? prepareCheck(request, workingDirectory)
          : preparePullRequest(request, threadId),
      )

      const watch: Active = {
        threadId,
        id: 100_000 + Math.floor(Math.random() * 2 ** 46),
        name,
        cwd: workingDirectory,
        watch: { target, startedAt, deadline: startedAt + request.timeout * second },
        ...(reading && { reading }),
      }

      const saved = yield* store((rows) => rows.save({ ...watch, runId })).pipe(
        Effect.mapError(unsaved),
        Effect.tap((added) => (added ? follow(watch, startedAt) : Effect.void)),
        Effect.uninterruptible,
      )

      if (!saved) {
        return yield* full()
      }

      return activeWatch(watch)
    })

    const discard = (thread: ThreadId, id: number) =>
      Effect.map(FiberMap.remove(polls, id), () => {
        forget(thread, id)

        host.changed(thread)
      })

    const cancel = (thread: ThreadId, id: number, startedAt?: number) =>
      Effect.gen(function* () {
        const cancelled = yield* store((saved) => saved.cancel(thread, id, startedAt)).pipe(
          Effect.mapError(() => new ToolFailure({ message: 'Could not cancel the watch.' })),
        )

        if (cancelled) {
          yield* discard(thread, id)
        }

        return cancelled
      })

    const service = ThreadWatches.of({
      start,
      active: (thread) => list(thread).map(activeWatch),
      output: (thread, id) =>
        Effect.gen(function* () {
          const watch = active.get(id)

          return watch?.threadId === thread
            ? {
                state: 'active' as const,
                ...activeOutcome(watch),
              }
            : yield* endedWatch(database, thread, id)
        }),
      cancel: (thread, id) => cancel(thread, id),
    })

    const resume = Effect.andThen(
      ThreadStore,
      store((saved) => saved.pending),
    ).pipe(
      Effect.provide(ThreadStore.sqlite(database)),
      Effect.tapError((error) => Effect.logWarning('Could not read the saved watches.', { error })),
      Effect.retry(Schedule.spaced('30 seconds')),
      Effect.flatMap(followAll),
    )

    const restart = Effect.fnUntraced(function* (threads: ReadonlyArray<ThreadId>) {
      const affected = threads.flatMap(list)

      for (const { id } of affected) {
        yield* FiberMap.remove(polls, id)
      }

      yield* followAll(affected)
    })

    const prune = Effect.fnUntraced(
      function* (thread: ThreadId) {
        for (const { id } of list(thread)) {
          if (Option.isNone(yield* reader((saved) => saved.find(thread, id)))) {
            yield* FiberMap.remove(polls, id)

            forget(thread, id)
          }
        }
      },
      Effect.ignore({ log: true }),
    )

    return {
      service,
      resume,
      restart,
      connect: (feed: PullRequestFeed) => {
        Deferred.doneUnsafe(feeds, Effect.succeed(feed))
      },
      released: (thread: ThreadId) => {
        if (list(thread).length > 0) {
          fork(prune(thread))
        }
      },
      list: (thread: ThreadId) => list(thread).map(summary),
      log: (thread: ThreadId, id: number) => {
        const watch = active.get(id)

        return watch?.threadId === thread ? watchLog(watch) : undefined
      },
      cancel,
      discard,
      subscribe: (listener: Listener) => {
        listeners.add(listener)

        return () => {
          listeners.delete(listener)
        }
      },
    }
  })

export type WatchList = Pick<
  Effect.Success<ReturnType<typeof makeThreadWatches>>,
  'list' | 'log' | 'cancel' | 'subscribe' | 'connect'
>

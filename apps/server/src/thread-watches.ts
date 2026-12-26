import { savedWaits, savedWatches } from '@harness/agent-loop/background-waits'
import type { PendingWatch } from '@harness/agent-loop/background-waits'
import { threadDatabaseReader, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { BackgroundLog, CommandSummary } from '@harness/contracts/background-command'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadWatch, WatchOutcome } from '@harness/contracts/thread-watch'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CommandSessions } from '@harness/tools/command-sessions'
import { ThreadWatches } from '@harness/tools/watch-tool'
import type { ActiveWatch } from '@harness/tools/watch-tool'
import { Clock, Effect, FiberMap, FiberSet, Option, Schedule, Semaphore } from 'effect'
import { SqlClient } from 'effect/sql'

import { storedThread } from './thread-attempt.ts'
import type { WorktreeReclaim } from './worktree-reclaim.ts'

type CheckoutRecovery = WorktreeReclaim['Service']['recovery']

const second = 1000
const checkTimeout = 60 * second
const longestDelay = 3600 * second
const brokenLimit = 5
const concurrentChecks = 4
const defaultInterval = 60

type Check = CommandSessions['Service']['check']

type CheckOutcome = { readonly exitCode?: number; readonly output: string }

type Active = PendingWatch & { last?: CheckOutcome & { readonly at: number } }

export type WatchHost = {
  readonly settled: (thread: ThreadId) => void
  readonly changed: (thread: ThreadId) => void
  readonly verify: (thread: ThreadId) => Effect.Effect<void, WorkspaceError>
}

type Listener = (thread: ThreadId, id: number) => void

const isBroken = ({ exitCode }: CheckOutcome) =>
  exitCode === undefined || exitCode === 126 || exitCode === 127

const conclude = (
  { exitCode }: CheckOutcome,
  failures: number,
  expired: boolean,
): WatchOutcome['result'] | undefined => {
  if (exitCode === 0) {
    return 'met'
  }

  if (exitCode === 100) {
    return 'failed'
  }

  if (failures >= brokenLimit) {
    return 'broken'
  }

  return expired ? 'timedOut' : undefined
}

const checkDelay = (watch: ThreadWatch, failures: number, now: number) =>
  Math.min(
    watch.target.interval * second * 2 ** failures,
    longestDelay,
    Math.max(watch.deadline - now, 0),
  )

const activeWatch = ({ id, name, watch, last }: Active): ActiveWatch => ({
  id,
  name,
  command: watch.target.command,
  interval: watch.target.interval,
  deadline: new Date(watch.deadline).toISOString(),
  ...(last?.exitCode !== undefined && { lastExitCode: last.exitCode }),
})

const summary = ({ id, name, watch }: Active): CommandSummary => ({
  id,
  name,
  completion: 'resume',
  status: 'running',
  startedAt: watch.startedAt,
  watch: true,
})

const checkLog = ({ watch, last }: Active): BackgroundLog => ({
  output: [
    `$ ${watch.target.command}`,
    ...(last
      ? [
          `Last check ${new Date(last.at).toISOString()}: ${last.exitCode === undefined ? 'could not run' : `exit ${last.exitCode}`}`,
          last.output,
        ]
      : []),
  ]
    .filter(Boolean)
    .join('\n'),
  truncated: false,
})

const savedStore =
  (access: typeof threadDatabaseReader | typeof threadDatabaseWriter, database: string) =>
  <A, E>(use: (saved: ReturnType<typeof savedWatches>) => Effect.Effect<A, E>) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => use(savedWatches(sql))).pipe(
      Effect.provide(access(database)),
    )

const checkOutcome = ({ exitCode, output }: CheckOutcome = { output: '' }) => ({
  output,
  ...(exitCode !== undefined && { exitCode }),
})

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
      ? {
          state: report.watch.result,
          ...checkOutcome({ ...report, output: report.watch.output }),
        }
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

const unsaved = () => new ToolFailure({ message: 'Could not save the watch.' })

export const makeThreadWatches = (database: string, check: Check, host: WatchHost) =>
  Effect.gen(function* () {
    const polls = yield* FiberMap.make<number>()
    const fork = yield* FiberSet.makeRuntime()
    const permits = yield* Semaphore.make(concurrentChecks)
    const active = new Map<number, Active>()
    const listeners = new Set<Listener>()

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

    const runOnce = ({ threadId, watch, cwd }: PendingWatch) =>
      check(watch.target.command, cwd, { verify: verified(host, threadId) }).pipe(
        Effect.timeoutOption(checkTimeout),
        Effect.map(
          Option.getOrElse((): CheckOutcome => ({
            output: 'The check did not exit within 60 seconds.',
          })),
        ),
        Effect.catch(({ message }) => Effect.succeed<CheckOutcome>({ output: message })),
        (once) => permits.withPermit(once),
      )

    const poll = Effect.fnUntraced(function* (thread: ThreadId, id: number) {
      let failures = 0

      while (true) {
        const found = yield* reader((saved) => saved.find(thread, id))

        if (Option.isNone(found)) {
          return forget(thread, id)
        }

        const { watch } = found.value
        const last = yield* runOnce(found.value)
        const now = yield* Clock.currentTimeMillis

        failures = isBroken(last) ? failures + 1 : 0

        const result = conclude(last, failures, now >= watch.deadline)

        if (result !== undefined) {
          yield* store((saved) => saved.settle(thread, id, { ...last, result, finishedAt: now }))

          forget(thread, id)

          return host.settled(thread)
        }

        active.set(id, { ...found.value, last: { ...last, at: now } })

        notify(thread, id)

        yield* Effect.sleep(checkDelay(watch, failures, now))
      }
    })

    const follow = (watch: PendingWatch) =>
      Effect.suspend(() => {
        active.set(watch.id, watch)

        notify(watch.threadId, watch.id)

        return FiberMap.run(
          polls,
          watch.id,
          poll(watch.threadId, watch.id).pipe(
            Effect.tapError((error) =>
              Effect.logWarning('Could not read a watch.', { id: watch.threadId, error }),
            ),
            Effect.retry(Schedule.spaced('30 seconds')),
          ),
        )
      })

    const start: ThreadWatches['Service']['start'] = Effect.fnUntraced(function* (
      request,
      { threadId, runId, workingDirectory },
    ) {
      const { command, name, kind, interval = defaultInterval, timeout } = request
      const syntax = yield* check(command, workingDirectory, { syntaxOnly: true })

      if (syntax.exitCode !== 0) {
        return yield* new ToolFailure({ message: `Invalid check command: ${syntax.output}` })
      }

      const startedAt = yield* Clock.currentTimeMillis

      const watch: PendingWatch = {
        threadId,
        id: 100_000 + Math.floor(Math.random() * 2 ** 46),
        name: name.trim(),
        cwd: workingDirectory,
        watch: {
          target: { kind, command, interval },
          startedAt,
          deadline: startedAt + timeout * second,
        },
      }

      const saved = yield* store((rows) => rows.save({ ...watch, runId })).pipe(
        Effect.mapError(unsaved),
        Effect.tap((added) => (added ? follow(watch) : Effect.void)),
        Effect.uninterruptible,
      )

      if (!saved) {
        return yield* new ToolFailure({ message: 'This thread already has 8 active watches.' })
      }

      return activeWatch(watch)
    })

    const list = (thread: ThreadId) =>
      Array.from(active.values()).filter(({ threadId }) => threadId === thread)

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
            ? { state: 'active' as const, ...checkOutcome(watch.last) }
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
      Effect.flatMap((watches) => Effect.forEach(watches, follow, { discard: true })),
    )

    const restart = Effect.fnUntraced(function* (threads: ReadonlyArray<ThreadId>) {
      const affected = threads.flatMap(list)

      for (const { id } of affected) {
        yield* FiberMap.remove(polls, id)
      }

      yield* Effect.forEach(affected, follow, { discard: true })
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
      released: (thread: ThreadId) => {
        if (list(thread).length > 0) {
          fork(prune(thread))
        }
      },
      list: (thread: ThreadId) => list(thread).map(summary),
      log: (thread: ThreadId, id: number) => {
        const watch = active.get(id)

        return watch?.threadId === thread ? checkLog(watch) : undefined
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
  'list' | 'log' | 'cancel' | 'subscribe'
>

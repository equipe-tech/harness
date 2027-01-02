import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { RunChange } from '@harness/contracts/run-changes'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { RunOutput } from '@harness/thread-runtime/run-observation'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import { Cause, Deferred, Effect, FiberSet, FileSystem, Option } from 'effect'

import { readRunDiff, summarizeRepository, total } from './run-snapshot-diff.ts'
import { makeSnapshotFolders } from './run-snapshot-folders.ts'
import { removeScopeIndexes } from './run-snapshot-index.ts'
import {
  deleteSnapshotRefs,
  endRef,
  scopeRefs,
  snapshotCommit,
  snapshotScope,
  startRef,
} from './run-snapshot-refs.ts'
import { makeRunSnapshotStore } from './run-snapshot-store.ts'
import type { RunRow, RunStart } from './run-snapshot-store.ts'
import type { ThreadLookup } from './thread-lookup.ts'
import { unavailable } from './workspace-unavailable.ts'

const startBudget = '5 seconds'

type TrackedRun = { readonly runId: RunId; readonly ready: Deferred.Deferred<void> }

const settledTags = new Set<ThreadEvent['_tag']>(['RunEnded', 'RunCancelled', 'RunPaused'])

const failedState = (error: { readonly _tag: string }): RunRow['state'] => {
  switch (error._tag) {
    case 'SnapshotUnsupported':
      return 'Unsupported'
    case 'SnapshotTooLarge':
      return 'TooLarge'
    default:
      return 'Failed'
  }
}

const savesFiles = (thread: Option.Option<SavedThread>) =>
  Option.filter(thread, ({ readOnly, sideChat }) => !readOnly && sideChat?.access !== 'ReadOnly')

const background = (work: Effect.Effect<void, unknown, FileSystem.FileSystem>) =>
  work.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.logWarning('Could not follow the files of a run', { cause }),
    ),
  )

const reported = (moment: 'start' | 'end', id: ThreadId, error: { readonly _tag: string }) =>
  error._tag === 'SnapshotUnsupported'
    ? Effect.void
    : Effect.logWarning(`Could not save the files at the ${moment} of a run`, { id, error })

export const makeRunSnapshots = Effect.fnUntraced(function* (
  database: string,
  stored: ThreadLookup,
  changed: (id: ThreadId) => void,
) {
  const fork = yield* FiberSet.makeRuntime<FileSystem.FileSystem>()
  const fs = yield* FileSystem.FileSystem
  const store = yield* makeRunSnapshotStore(database).pipe(Effect.orDie)
  const folders = yield* makeSnapshotFolders
  const tracked = new Map<ThreadId, TrackedRun>()
  const finishing = new Map<ThreadId, Deferred.Deferred<void>>()

  const settled = (id: ThreadId) =>
    Effect.suspend(() => {
      const pending = finishing.get(id)

      return pending ? Deferred.await(pending) : Effect.void
    })

  const remember = (id: ThreadId) => (repository: string) =>
    store.remember(id, repository).pipe(Effect.ignore)

  const takeStart = Effect.fnUntraced(function* (run: RunRow, cwd: string) {
    yield* settled(run.thread)

    return yield* folders
      .captureStart({
        cwd,
        ref: startRef(run.thread, run.ordinal),
        remember: remember(run.thread),
      })
      .pipe(
        Effect.as<RunStart>('Fresh'),
        Effect.catchTag('SnapshotTooLarge', () => Effect.succeed<RunStart>('TooLarge')),
      )
  })

  const openRun = Effect.fnUntraced(function* (id: ThreadId, runId: RunId, fresh: boolean) {
    const thread = savesFiles(yield* stored(id))

    if (Option.isNone(thread)) {
      return
    }

    const { created, run } = yield* store.open(id, runId)

    if (run !== undefined && !created) {
      yield* store.reopened(run)
    }

    if (run === undefined || !created || !fresh) {
      return
    }

    const start = yield* takeStart(run, thread.value.cwd).pipe(
      Effect.tapError((error) => reported('start', id, error)),
      Effect.orElseSucceed((): RunStart => 'Pending'),
    )

    yield* store.started(run, start)
  })

  const begin = (id: ThreadId, runId: RunId, fresh: boolean) => {
    const run: TrackedRun = { runId, ready: Deferred.makeUnsafe<void>() }

    tracked.set(id, run)

    fork(
      background(
        openRun(id, runId, fresh).pipe(Effect.timeoutOption(startBudget), Effect.asVoid),
      ).pipe(Effect.ensuring(Deferred.succeed(run.ready, undefined))),
    )

    return run
  }

  const baseline = Effect.fnUntraced(function* (run: RunRow, cwd: string) {
    if (run.start === 'Fresh') {
      return { start: run.start, ref: startRef(run.thread, run.ordinal) }
    }

    const previous = yield* store.previousEnd(run.thread, run.ordinal)
    const ref = previous === undefined ? undefined : endRef(run.thread, previous)

    const saved =
      ref !== undefined &&
      (yield* snapshotCommit(cwd, ref).pipe(Effect.orElseSucceed(() => undefined))) !== undefined

    if (saved) {
      return { start: 'Previous' as const, ref }
    }

    return { start: run.start === 'TooLarge' ? run.start : ('Unknown' as const), ref: undefined }
  })

  const finish = Effect.fnUntraced(function* (id: ThreadId, runId: RunId, sequence: number) {
    const run = yield* store.find(id, runId)
    const thread = savesFiles(yield* stored(id))

    if (run === undefined || Option.isNone(thread)) {
      return
    }

    const { cwd } = thread.value
    const { start, ref: previousRef } = yield* baseline(run, cwd)

    const result = yield* folders
      .captureEnd({
        cwd,
        ref: endRef(id, run.ordinal),
        previousRef,
        remember: remember(id),
      })
      .pipe(
        Effect.flatMap((captured) => Effect.forEach(captured, summarizeRepository)),
        Effect.map((ranges) => ({
          state: start === 'TooLarge' ? ('TooLarge' as const) : ('Saved' as const),
          ranges: ranges.filter((range) => range !== undefined),
        })),
        Effect.tapError((error) => reported('end', id, error)),
        Effect.catch((error) => Effect.succeed({ state: failedState(error), ranges: [] })),
      )

    yield* store.save(run, { ...result, start }, sequence)

    yield* Effect.sync(() => changed(id))
  })

  const end = (id: ThreadId, runId: RunId, sequence: number) => {
    const run = tracked.get(id)
    const before = finishing.get(id)
    const done = Deferred.makeUnsafe<void>()

    tracked.delete(id)

    finishing.set(id, done)

    const work = background(
      Effect.gen(function* () {
        if (before) {
          yield* Deferred.await(before)
        }

        if (run) {
          yield* Deferred.await(run.ready)
        }

        yield* finish(id, runId, sequence)
      }),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          Deferred.doneUnsafe(done, Effect.void)

          if (finishing.get(id) === done) {
            finishing.delete(id)
          }
        }),
      ),
    )

    fork(work)
  }

  const sweep = Effect.gen(function* () {
    for (const { thread, repository } of yield* store.deleted) {
      const scoped = snapshotScope(thread)

      if (yield* fs.exists(repository)) {
        yield* deleteSnapshotRefs(repository, yield* scopeRefs(repository, scoped))

        yield* removeScopeIndexes(repository, scoped)
      }

      yield* store.forget(thread, repository)
    }
  })

  const recover = Effect.gen(function* () {
    for (const { thread, runId, sequence } of yield* store.unfinished) {
      end(thread, runId, sequence)
    }

    yield* sweep
  })

  fork(background(recover))

  const observe = ({ threadId, event }: Extract<RunOutput, { _tag: 'EventAppended' }>) => {
    if (!('runId' in event) || event.runId === undefined) {
      return
    }

    if (settledTags.has(event._tag)) {
      end(threadId, event.runId, event.sequence)
    } else if (event._tag === 'InputAccepted' && tracked.get(threadId)?.runId !== event.runId) {
      begin(threadId, event.runId, true)
    }
  }

  return {
    observe,
    beforeTool: (id: ThreadId, runId: RunId) =>
      Effect.suspend(() => {
        const run = tracked.get(id)

        return Deferred.await((run?.runId === runId ? run : begin(id, runId, false)).ready)
      }),
    release: (ids: ReadonlyArray<ThreadId>) =>
      Effect.sync(() =>
        fork(background(Effect.andThen(Effect.forEach(ids, settled, { discard: true }), sweep))),
      ),
    changes: (id: ThreadId) =>
      store.shown(id).pipe(
        Effect.map((rows) =>
          rows.map(({ runId, sequence, state, ranges }): RunChange => ({
            runId,
            sequence,
            files: total(ranges.map(({ files }) => files)),
            additions: total(ranges.map(({ additions }) => additions)),
            deletions: total(ranges.map(({ deletions }) => deletions)),
            ...(state === 'TooLarge' && { tooLarge: true }),
          })),
        ),
        Effect.mapError(unavailable),
      ),
    files: (id: ThreadId, runId: RunId) =>
      Effect.gen(function* () {
        const run = yield* store.find(id, runId).pipe(Effect.mapError(unavailable))

        if (run === undefined || run.ranges.length === 0) {
          return yield* new WorkspaceError({ reason: 'NotFound' })
        }

        return yield* readRunDiff(run.ranges).pipe(Effect.mapError(unavailable))
      }).pipe(Effect.provideService(FileSystem.FileSystem, fs)),
  }
})

export type RunSnapshots = Effect.Success<ReturnType<typeof makeRunSnapshots>>

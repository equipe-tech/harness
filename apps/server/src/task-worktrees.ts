import { basename, join } from 'node:path'

import { isolatedTask } from '@harness/agent-loop/task-checkouts'
import type { IsolatedTask, TaskCheckouts } from '@harness/agent-loop/task-checkouts'
import { projectRunTasks, projectThreadRun } from '@harness/agent-loop/thread-status'
import type { DelegatedTask } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ThreadId } from '@harness/contracts/ids'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, FileSystem, Layer, Option, RcMap, Semaphore } from 'effect'

import { git } from './git-checkout.ts'
import { escapeXml } from './prompt-listing.ts'
import {
  captureResult,
  changedFiles,
  createRef,
  integrationCommand,
  readRef,
  snapshotCheckout,
  TaskCheckoutRefused,
  taskRefs,
} from './task-snapshot.ts'

type TaskWorktree = Parameters<ThreadCatalog['Service']['taskWorktrees']['save']>[0]

const failureText = (error: unknown) => {
  if (typeof error !== 'object' || error === null) {
    return String(error)
  }

  if ('output' in error) {
    return String(error.output)
  }

  return 'message' in error ? String(error.message).replace(/\.$/u, '') : String(error)
}

const isolatedPrompt = (prompt: string, { root, path, prefix }: TaskWorktree, cwd: string) => {
  const logical = prefix === '' ? cwd : cwd.slice(0, -(prefix.length + 1))

  const rewritten = [...new Set([root, logical])].reduce(
    (text, from) =>
      text
        .replaceAll(`${from}/`, `${path}/`)
        .replaceAll(`${escapeXml(from)}/`, `${escapeXml(path)}/`),
    prompt,
  )

  return `${rewritten}\n\n# Isolated worktree\n\nYou work in your own Git worktree at ${path}. It started as a branchless snapshot of ${root}, with its uncommitted and untracked files. Do not edit files in ${root}. Ignored files, such as installed dependencies and .env, are absent. You do not need to commit. Harness saves your result.`
}

export const makeTaskWorktrees = Effect.fnUntraced(function* <E>(
  database: string,
  catalogLayer: Layer.Layer<ThreadCatalog, E>,
  home: string,
  closeCommandSessions: (worker: ThreadId) => Effect.Effect<void>,
) {
  const fs = yield* FileSystem.FileSystem
  const context = yield* Layer.build(catalogLayer).pipe(Effect.orDie)
  const catalog = Context.get(context, ThreadCatalog)

  const history = (thread: ThreadId) =>
    Effect.flatMap(ThreadStore, ({ read }) => read(thread)).pipe(
      Effect.provide(ThreadStore.sqlite(database)),
    )

  const turns = yield* RcMap.make({ lookup: (_worker: ThreadId) => Semaphore.make(1) })

  const serialized =
    (worker: ThreadId) =>
    <A, E>(work: Effect.Effect<A, E>) =>
      Effect.scoped(Effect.flatMap(RcMap.get(turns, worker), (turn) => turn.withPermit(work)))

  const saved = Effect.fnUntraced(function* (worker: ThreadId) {
    const row = yield* catalog.taskWorktrees.find(worker)

    if (row === undefined) {
      return yield* new TaskCheckoutRefused({ message: `Worker ${worker} has no saved worktree.` })
    }

    return row
  })

  const coordinatorThread = Effect.fnUntraced(function* (coordinator: ThreadId) {
    return Option.getOrThrow(yield* catalog.find(coordinator))
  })

  const present = ({ ready, path }: TaskWorktree) =>
    ready ? fs.exists(join(path, '.git')) : Effect.succeed(false)

  const checkedOut = Effect.fnUntraced(function* (row: TaskWorktree) {
    if (yield* present(row)) {
      return row.path
    }

    if (row.ready && (yield* fs.exists(row.path))) {
      return yield* new TaskCheckoutRefused({
        message: `The worktree ${row.path} lost its .git file.`,
      })
    }

    return undefined
  })

  const ensure = Effect.fnUntraced(function* (row: TaskWorktree) {
    if (yield* present(row)) {
      return
    }

    if (!row.ready) {
      yield* fs.remove(row.path, { recursive: true, force: true })
    }

    yield* git(row.repository, ['worktree', 'add', '--force', '--detach', row.path, row.head]).pipe(
      Effect.catch((error) =>
        fs
          .exists(join(row.path, '.git'))
          .pipe(
            Effect.flatMap((added) =>
              added
                ? Effect.logWarning('A Git hook failed in a new task worktree.', { error })
                : Effect.fail(error),
            ),
          ),
      ),
    )

    yield* fs.makeDirectory(join(row.path, row.prefix), { recursive: true })

    yield* catalog.taskWorktrees.setReady(row.worker, true)
  })

  const capture = Effect.fnUntraced(function* (task: IsolatedTask, partial: boolean) {
    const row = yield* saved(task.worker)
    const refs = taskRefs(task)
    const base = yield* readRef(row.repository, refs.base)

    if (Option.isNone(base)) {
      return Option.none()
    }

    yield* closeCommandSessions(task.worker)

    const result = yield* captureResult(row.repository, yield* checkedOut(row), {
      base: base.value,
      ref: refs.result,
      message: `harness: ${partial ? 'partial result' : 'result'} of worker ${task.worker}`,
    })

    yield* catalog.taskWorktrees.setHead(task.worker, result)

    return Option.some({ row, base: base.value, ref: refs.result, result })
  })

  const captureLatest = Effect.fnUntraced(function* (
    coordinator: ThreadId,
    tasks: ReadonlyArray<DelegatedTask>,
  ) {
    for (const task of tasks.toReversed()) {
      if (Option.isSome(yield* capture(isolatedTask(coordinator, task), true))) {
        return
      }
    }
  })

  const delegations = (coordinator: ThreadId, worker: ThreadId) =>
    history(coordinator).pipe(
      Effect.map((events) => ({
        events,
        tasks: events.filter(
          (event): event is DelegatedTask =>
            event._tag === 'TaskDelegated' && event.worker === worker,
        ),
      })),
    )

  const sweep = (coordinator: ThreadId, worker: ThreadId, remove: boolean) =>
    Effect.gen(function* () {
      const row = yield* catalog.taskWorktrees.find(worker)

      if (row === undefined) {
        return
      }

      const { events, tasks } = yield* delegations(coordinator, worker)
      const latest = tasks.at(-1)
      const run = projectThreadRun(yield* history(worker))

      const open =
        latest !== undefined &&
        projectRunTasks(events, latest.runId).open.some(({ task }) => task.worker === worker)

      if (open || (run.runId !== undefined && run.failure === undefined)) {
        return
      }

      yield* captureLatest(coordinator, tasks)

      if (remove && (yield* present(row))) {
        yield* git(row.repository, ['worktree', 'remove', row.path])

        yield* catalog.taskWorktrees.setReady(worker, false)
      }
    }).pipe(serialized(worker))

  const tidy = (row: TaskWorktree) =>
    Effect.gen(function* () {
      const thread = Option.getOrUndefined(yield* catalog.find(row.coordinator))

      yield* sweep(row.coordinator, row.worker, thread === undefined || thread.archivedAt !== null)

      if (thread === undefined && !(yield* present(yield* saved(row.worker)))) {
        yield* catalog.taskWorktrees.forget(row.worker)
      }
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning('Could not clean up a task worktree.', { path: row.path, error }),
      ),
    )

  const snapshot: TaskCheckouts['snapshot'] = (task) =>
    Effect.gen(function* () {
      const { cwd } = yield* coordinatorThread(task.coordinator)

      const { root, repository, prefix, commit } = yield* snapshotCheckout(
        cwd,
        `harness: base of worker ${task.worker}`,
      ).pipe(Effect.provideService(FileSystem.FileSystem, fs))

      const base = yield* createRef(repository, taskRefs(task).base, commit)

      const path = join(
        home,
        '.harness',
        'task-worktrees',
        basename(root) || 'project',
        task.worker,
      )

      yield* catalog.taskWorktrees.save({
        worker: task.worker,
        coordinator: task.coordinator,
        repository,
        root,
        prefix,
        path,
        head: base,
        ready: false,
      })

      return base
    }).pipe(
      Effect.mapError(
        (error) =>
          new ToolFailure({
            message:
              error._tag === 'TaskCheckoutRefused'
                ? error.message
                : `Could not snapshot the checkout: ${failureText(error)}`,
          }),
      ),
    )

  const finish: TaskCheckouts['finish'] = (task, partial) =>
    Effect.gen(function* () {
      const captured = yield* capture(task, partial)

      if (Option.isNone(captured)) {
        return `Worker ${task.worker} never started in its worktree, so it saved no result.`
      }

      const { row, base, ref, result } = captured.value
      const { count, lines } = yield* changedFiles(row.repository, base, result)

      return [
        `Worker ${task.worker} ran in its own worktree, isolated from your checkout.${partial ? ' Its result is partial, because it did not finish.' : ''}`,
        `Worktree: ${row.path}\nBase: ${base}\nResult: ${result}\nRef: ${ref}`,
        ...(count === 0
          ? ['Changed files: none.']
          : [
              `Changed files (${count}):\n${lines.join('\n')}`,
              `To integrate, run this command in your checkout:\n${integrationCommand(row.root, base, result)}\nIf it fails, nothing changed. Add --reject after apply to apply what fits and write the rest to .rej files.`,
            ]),
        'The worker does not see changes that you made after its first snapshot.',
      ].join('\n\n')
    }).pipe(
      serialized(task.worker),
      Effect.catch((error) =>
        catalog.taskWorktrees.find(task.worker).pipe(
          Effect.map((row) => row?.path),
          Effect.orElseSucceed(() => undefined),
          Effect.map(
            (path) =>
              `Could not save the result of worker ${task.worker}: ${failureText(error)}${path === undefined ? '' : `. Its files are in ${path}.`}`,
          ),
        ),
      ),
    )

  const describe: TaskCheckouts['describe'] = (task) =>
    Effect.gen(function* () {
      const { path, root, repository } = yield* saved(task.worker)
      const refs = taskRefs(task)
      const base = Option.getOrUndefined(yield* readRef(repository, refs.base))

      if (base === undefined) {
        return `It works in its own worktree ${path}. Its new task has not started there.`
      }

      return `It works in its own worktree ${path}, from base ${base}. Its partial work is saved as ${refs.result} after it stops. To integrate it then, run this command in your checkout:\n${integrationCommand(root, base, refs.result)}`
    }).pipe(Effect.orElseSucceed(() => 'It works in its own worktree.'))

  return {
    snapshot,
    finish,
    describe,
    place: (coordinator: ThreadId, worker: ThreadId) =>
      Effect.gen(function* () {
        const row = yield* saved(worker)
        const thread = yield* coordinatorThread(coordinator)

        return {
          cwd: join(row.path, row.prefix),
          systemPrompt: isolatedPrompt(thread.systemPrompt, row, thread.cwd),
          project: thread.project ?? thread.cwd,
        }
      }),
    begin: (coordinator: ThreadId, task: DelegatedTask) =>
      Effect.gen(function* () {
        const row = yield* saved(task.worker)

        yield* ensure(row)

        const refs = taskRefs(isolatedTask(coordinator, task))

        if (Option.isSome(yield* readRef(row.repository, refs.base))) {
          return
        }

        const { tasks } = yield* delegations(coordinator, task.worker)

        yield* captureLatest(
          coordinator,
          tasks.filter(({ sequence }) => sequence < task.sequence),
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning('Could not save the previous result of a worker.', { error }),
          ),
        )

        yield* createRef(row.repository, refs.base, (yield* saved(task.worker)).head)
      }).pipe(serialized(task.worker)),
    settle: (coordinator: ThreadId, worker: ThreadId) => sweep(coordinator, worker, false),
    release: (coordinator: ThreadId) =>
      catalog.taskWorktrees.list.pipe(
        Effect.flatMap((rows) =>
          Effect.forEach(
            rows.filter((row) => row.coordinator === coordinator),
            ({ worker, path }) =>
              sweep(coordinator, worker, true).pipe(
                Effect.catch((error) =>
                  Effect.logWarning('Could not remove a task worktree.', { path, error }),
                ),
              ),
            { discard: true },
          ),
        ),
        Effect.catch((error) =>
          Effect.logWarning('Could not list task worktrees.', { coordinator, error }),
        ),
      ),
    recover: catalog.taskWorktrees.list.pipe(
      Effect.flatMap((rows) => Effect.forEach(rows, tidy, { discard: true })),
      Effect.catch((error) => Effect.logWarning('Could not list task worktrees.', { error })),
    ),
  }
})

export type TaskWorktrees = Effect.Success<ReturnType<typeof makeTaskWorktrees>>

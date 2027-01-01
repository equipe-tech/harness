import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import type { FileSystem } from 'effect'
import { Data, Effect, Option, Semaphore } from 'effect'

import { linkedDirectory, repository } from './checkout-repair-path.ts'
import { git, removeWorktree, withoutMonitor } from './git-checkout.ts'
import { optionalInfo } from './optional-path.ts'
import { registrationIdentity } from './worktree-storage-inspection.ts'

class ChangedWorktree extends Data.TaggedError('ChangedWorktree') {}

const detachedPrefix = '.harness-removed-'

const isDetachedWorktree = (name: string) =>
  name.startsWith(detachedPrefix) && /^[0-9a-f-]{36}$/u.test(name.slice(detachedPrefix.length))

const ensureUnchanged = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  admin: string,
  detached: string,
  restored?: string,
) {
  if (restored !== undefined) {
    const { identity } = yield* registrationIdentity(fs, detached, admin)

    yield* ensureSafe(identity === restored)
  }

  const status = yield* git(detached, [
    '--no-optional-locks',
    `--git-dir=${admin}`,
    `--work-tree=${detached}`,
    ...withoutMonitor,
    'status',
    '--porcelain',
    '--untracked-files=all',
    ...(restored === undefined ? [] : ['--ignored']),
    '--ignore-submodules=none',
  ])

  if (status.length > 0) {
    return yield* new ChangedWorktree()
  }
})

type Journal = ThreadCatalog['Service']['removals']

type Removal = Effect.Success<Journal['pending']>[number]

type Move = Omit<Removal, 'released'>

const ensureSafe = (safe: boolean) => (safe ? Effect.void : Effect.fail(new ChangedWorktree()))

const identityOf = (info: FileSystem.File.Info | undefined) =>
  info?.type === 'Directory'
    ? Option.map(info.ino, (inode) => [info.dev, inode, Option.getOrNull(info.birthtime)].join(':'))
    : Option.none()

const sameDirectory = (info: FileSystem.File.Info | undefined, identity: string) =>
  Option.contains(identityOf(info), identity)

const checkPaths = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  { path, detached }: Move,
) {
  const parent = dirname(path)

  yield* ensureSafe(
    isAbsolute(path) &&
      path === resolve(path) &&
      detached === join(parent, basename(detached)) &&
      isDetachedWorktree(basename(detached)),
  )

  yield* ensureSafe((yield* fs.realPath(parent)) === parent)
})

const putBack = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, move: Move) {
  const { project, path, detached, identity } = move

  yield* checkPaths(fs, move)

  yield* ensureSafe(sameDirectory(yield* optionalInfo(fs, detached), identity))

  yield* ensureSafe((yield* optionalInfo(fs, path)) === undefined)

  yield* linkedDirectory(fs, yield* repository(fs, project), detached, path)

  yield* fs.rename(detached, path)
})

export const makeWorktreeRemoval = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  journal: Journal,
) {
  const scope = yield* Effect.scope
  const turn = yield* Semaphore.make(1)

  const inTurn = <A, E, R>(work: Effect.Effect<A, E, R>) => turn.withPermit(work)

  const erase = (move: Move) =>
    inTurn(
      Effect.gen(function* () {
        yield* checkPaths(fs, move)

        yield* ensureSafe(sameDirectory(yield* optionalInfo(fs, move.detached), move.identity))

        yield* fs.remove(move.detached, { recursive: true, force: true })

        yield* journal.forget(move.detached)
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning('Could not delete the files of a removed worktree.', {
          path: move.detached,
          error,
        }),
      ),
    )

  const restore = (move: Move) =>
    putBack(fs, move).pipe(Effect.andThen(journal.forget(move.detached)))

  const remove = (
    project: string,
    original: string,
    path: string,
    force: boolean,
    restored?: string,
  ) =>
    Effect.gen(function* () {
      const admin = yield* linkedDirectory(fs, yield* repository(fs, project), path)
      const detached = join(dirname(path), `${detachedPrefix}${crypto.randomUUID()}`)
      const identity = yield* Effect.fromOption(identityOf(yield* optionalInfo(fs, path)))
      const move = { project, original, path, detached, identity }

      yield* checkPaths(fs, move)

      yield* ensureSafe((yield* optionalInfo(fs, detached)) === undefined)

      yield* journal.record(move)

      yield* fs.rename(path, detached)

      yield* (force ? Effect.void : ensureUnchanged(fs, admin, detached, restored)).pipe(
        Effect.andThen(Effect.flatMap(optionalInfo(fs, path), (info) => ensureSafe(!info))),
        Effect.andThen(removeWorktree(project, path, force)),
        Effect.tapError(() => restore(move).pipe(Effect.ignore({ log: 'Warn' }))),
      )

      yield* journal.release(detached)

      yield* Effect.forkIn(erase(move), scope)
    }).pipe(Effect.uninterruptible)

  const recover = Effect.fnUntraced(function* (move: Removal) {
    const { path, detached, released, identity } = move

    yield* checkPaths(fs, move)

    if ((yield* optionalInfo(fs, detached)) === undefined) {
      yield* ensureSafe(released || sameDirectory(yield* optionalInfo(fs, path), identity))

      yield* journal.forget(detached)
    } else if (released) {
      yield* Effect.forkIn(erase(move), scope)
    } else {
      yield* restore(move)
    }
  })

  const interrupted = Effect.fnUntraced(function* () {
    const blocked = new Set<string>()

    for (const move of yield* journal.pending) {
      yield* recover(move).pipe(
        Effect.catch((error) => {
          blocked.add(move.original)

          return Effect.logWarning('Kept an unresolved worktree removal.', {
            path: move.original,
            detached: move.detached,
            error,
          })
        }),
      )
    }

    return blocked
  })

  return { remove, interrupted, inTurn }
})

export type WorktreeRemoval = Effect.Success<ReturnType<typeof makeWorktreeRemoval>>

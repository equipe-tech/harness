import { dirname, join, resolve } from 'node:path'

import type { FileSystem } from 'effect'
import { Data, Effect, Option, Semaphore } from 'effect'

import { git, removeWorktree, withoutMonitor } from './git-checkout.ts'

class ChangedWorktree extends Data.TaggedError('ChangedWorktree') {}

const detachedPrefix = '.harness-removed-'

export const isDetachedWorktree = (name: string) =>
  name.startsWith(detachedPrefix) && /^[0-9a-f-]{36}$/u.test(name.slice(detachedPrefix.length))

const ensureUnchanged = Effect.fnUntraced(function* (admin: string, detached: string) {
  const status = yield* git(detached, [
    '--no-optional-locks',
    `--git-dir=${admin}`,
    `--work-tree=${detached}`,
    ...withoutMonitor,
    'status',
    '--porcelain',
    '--untracked-files=all',
    '--ignore-submodules=none',
  ])

  if (status.length > 0) {
    return yield* new ChangedWorktree()
  }
})

export const makeWorktreeRemoval = Effect.fnUntraced(function* (fs: FileSystem.FileSystem) {
  const scope = yield* Effect.scope
  const turn = yield* Semaphore.make(1)

  const inTurn = <A, E, R>(work: Effect.Effect<A, E, R>) => turn.withPermit(work)

  const erase = (detached: string) =>
    inTurn(fs.remove(detached, { recursive: true, force: true })).pipe(
      Effect.catch((error) =>
        Effect.logWarning('Could not delete the files of a removed worktree.', {
          path: detached,
          error,
        }),
      ),
    )

  const remove = (project: string, path: string, force: boolean) =>
    Effect.gen(function* () {
      const admin = yield* git(path, ['rev-parse', '--absolute-git-dir'])
      const detached = join(dirname(path), `${detachedPrefix}${crypto.randomUUID()}`)

      yield* fs.rename(path, detached)

      yield* (force ? Effect.void : ensureUnchanged(admin, detached)).pipe(
        Effect.andThen(removeWorktree(project, path, force)),
        Effect.tapError(() => fs.rename(detached, path)),
      )

      yield* Effect.forkIn(erase(detached), scope)
    }).pipe(Effect.uninterruptible)

  const origin = Effect.fnUntraced(function* (detached: string) {
    const pointer = yield* fs.readFileString(join(detached, '.git'))
    const admin = resolve(detached, pointer.replace(/^gitdir: /u, '').trim())

    return dirname(resolve(admin, (yield* fs.readFileString(join(admin, 'gitdir'))).trim()))
  })

  const putBack = Effect.fnUntraced(function* (detached: string) {
    const path = yield* origin(detached).pipe(
      Effect.asSome,
      Effect.catchIf(
        ({ reason }) => reason._tag === 'NotFound',
        () => Effect.succeedNone,
      ),
    )

    if (Option.isNone(path) || (yield* fs.exists(path.value))) {
      return false
    }

    yield* fs.rename(detached, path.value)

    return true
  })

  const interrupted = Effect.fnUntraced(function* (roots: ReadonlySet<string>) {
    const left: Array<string> = []

    for (const root of roots) {
      const names = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []))

      for (const name of names.filter(isDetachedWorktree)) {
        const detached = join(root, name)

        if (!(yield* putBack(detached).pipe(Effect.orElseSucceed(() => true)))) {
          left.push(detached)
        }
      }
    }

    return left
  })

  return { remove, interrupted, erase, inTurn }
})

export type WorktreeRemoval = Effect.Success<ReturnType<typeof makeWorktreeRemoval>>

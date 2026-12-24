import { dirname, join } from 'node:path'

import { canonicalDatabase } from '@harness/agent-loop/thread-database'
import type { ThreadId } from '@harness/contracts/ids'
import { SqliteFileLock } from '@harness/sqlite-file-lock/sqlite-file-lock'
import { Data, Deferred, Effect, FileSystem, Option } from 'effect'

export class ThreadLockError extends Data.TaggedError('ThreadLockError')<{
  readonly threadId: ThreadId
  readonly reason: 'Busy' | 'Unavailable'
}> {
  override get message() {
    return this.reason === 'Busy'
      ? `Thread ${this.threadId} is already open in another harness process.`
      : `Could not lock thread ${this.threadId}.`
  }
}

const threadLocksDirectory = (filename: string) =>
  canonicalDatabase(filename).pipe(
    Effect.map((database) => join(dirname(database), 'thread-locks')),
  )

const threadLockPath = (directory: string, threadId: ThreadId) => {
  const key = new Bun.CryptoHasher('sha256').update(threadId).digest('hex')

  return join(directory, `${key}.lock`)
}

const threadActivityPath = (directory: string, threadId: ThreadId) =>
  `${threadLockPath(directory, threadId)}.active`

const undecided = new Map<string, Deferred.Deferred<void>>()

const openDecision = (path: string) => {
  const decision = Deferred.makeUnsafe<void>()

  undecided.set(path, decision)

  return () => {
    if (undecided.get(path) === decision) {
      undecided.delete(path)

      Deferred.doneUnsafe(decision, Effect.void)
    }
  }
}

const awaitDecision = (path: string): Effect.Effect<void> =>
  Effect.suspend(() => {
    const decision = undecided.get(path)

    return decision ? Effect.andThen(Deferred.await(decision), awaitDecision(path)) : Effect.void
  })

const holdThread =
  (mode: 'Immediate' | 'Exclusive', hold = SqliteFileLock.hold) =>
  <A, E, R>(directory: string, threadId: ThreadId, run: Effect.Effect<A, E, R>) => {
    const path =
      mode === 'Immediate'
        ? threadLockPath(directory, threadId)
        : threadActivityPath(directory, threadId)

    return hold(path, mode, Effect.result(run)).pipe(
      Effect.mapError(
        ({ reason }) =>
          new ThreadLockError({
            threadId,
            reason: reason === 'Timeout' && mode === 'Immediate' ? 'Busy' : 'Unavailable',
          }),
      ),
      Effect.flatMap(Effect.fromResult),
    )
  }

const threadLock = (mode: 'Immediate' | 'Exclusive') => {
  const hold = holdThread(mode)

  return <A, E, R>(filename: string, threadId: ThreadId, run: Effect.Effect<A, E, R>) =>
    Effect.flatMap(threadLocksDirectory(filename), (directory) => {
      const held = hold(directory, threadId, run)

      return mode === 'Immediate'
        ? Effect.andThen(awaitDecision(threadLockPath(directory, threadId)), held)
        : held
    })
}

export const withThreadLock = threadLock('Immediate')
export const trackThreadRun = threadLock('Exclusive')

export const makeThreadLocks = Effect.fnUntraced(function* (filename: string) {
  const directory = yield* threadLocksDirectory(filename)
  const { claim, hold } = yield* SqliteFileLock.makeReservations
  const own = holdThread('Immediate', hold)
  const track = holdThread('Exclusive', hold)

  return {
    claim: (threadId: ThreadId) => {
      const path = threadLockPath(directory, threadId)
      const unlock = Option.getOrUndefined(claim(path))

      if (!unlock) {
        return undefined
      }

      const decide = openDecision(path)
      const release = Option.liftThrowable(unlock)

      return {
        decide,
        release: () => {
          const released = Option.isSome(release())

          decide()

          return released
        },
      }
    },
    withThreadLock: <A, E, R>(threadId: ThreadId, run: Effect.Effect<A, E, R>) =>
      own(directory, threadId, run),
    trackThreadRun: <A, E, R>(threadId: ThreadId, run: Effect.Effect<A, E, R>) =>
      track(directory, threadId, run),
  }
})

const checkRun = (directory: string) => (threadId: ThreadId) =>
  SqliteFileLock.isActive(threadActivityPath(directory, threadId))

export const threadRunIsLive = (filename: string, threadId: ThreadId) =>
  threadLocksDirectory(filename).pipe(Effect.flatMap((directory) => checkRun(directory)(threadId)))

export const threadRunProbe = Effect.fnUntraced(function* (filename: string) {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* threadLocksDirectory(filename)
  const exists = yield* fs.exists(directory).pipe(Effect.orElseSucceed(() => true))

  return exists ? checkRun(directory) : undefined
})

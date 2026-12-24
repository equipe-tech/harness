import { afterAll, beforeAll, expect, test } from 'bun:test'
import { closeSync, openSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Effect, Fiber, FileSystem, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { makeFileReservations } from './file-reservations.ts'
import type { LockMode } from './lock-connection.ts'
import { makeRetainedLocks } from './retained-locks.ts'
import { SqliteFileLock } from './sqlite-file-lock.ts'
import { free, refused, requireHold, startLockPeer } from './start-lock-peer.fixture.ts'

const directory = await mkdtemp(join(tmpdir(), 'harness-idle-lock-'))

const existingDirectory = FileSystem.layerNoop({
  exists: () => Effect.succeed(true),
  makeDirectory: () => Effect.void,
})

let peer: Awaited<ReturnType<typeof startLockPeer>>

beforeAll(async () => {
  peer = await startLockPeer()
})

afterAll(() => peer.stop(directory))

const occupyDescriptors = () => {
  const unrelated = join(directory, 'unrelated')

  writeFileSync(unrelated, '')

  const opened = Array.from({ length: 64 }, () => openSync(unrelated, 'r+'))

  return { [Symbol.dispose]: () => opened.forEach((descriptor) => closeSync(descriptor)) }
}

const expectHeldAtPath = async (
  locks: ReturnType<typeof makeRetainedLocks>,
  mode: LockMode,
  filename: string,
) => {
  using _occupied = occupyDescriptors()

  const release = requireHold(locks.reserve, filename)

  expect(await peer.inspect(filename)).toEqual(refused[mode])

  release()

  expect(await peer.inspect(filename)).toEqual(free)
}

type Reserve = ReturnType<typeof makeRetainedLocks>['reserve']

const closedSet = makeFileReservations()

closedSet.close()

const attempt = (reserve: Reserve) => (filename: string) =>
  Effect.map(
    Effect.result(Effect.try(() => reserve(filename))),
    (result) => Result.isSuccess(result) && result.success !== undefined,
  )

const contenders: ReadonlyArray<
  readonly [
    string,
    LockMode,
    (filename: string) => Effect.Effect<boolean, unknown, FileSystem.FileSystem>,
  ]
> = [
  [
    'status probe',
    'Exclusive',
    (filename) => Effect.map(SqliteFileLock.isActive(filename), (active) => !active),
  ],
  [
    'dedicated lock',
    'Immediate',
    (filename) =>
      Effect.map(
        Effect.result(SqliteFileLock.hold(filename, 'Immediate', Effect.void)),
        Result.isSuccess,
      ),
  ],
  ['grouped lock', 'Exclusive', attempt(closedSet.Exclusive)],
  ['second set of retained locks', 'Immediate', attempt(makeRetainedLocks('Immediate', 1).reserve)],
]

test.each(contenders)(
  'a %s that another process refused does not redirect the next hold of an idle file',
  async (name, mode, contend) => {
    const filename = join(directory, name)
    const locks = makeRetainedLocks(mode, 1)

    try {
      requireHold(locks.reserve, filename)()

      await peer.hold(filename)

      expect(
        await contend(filename).pipe(Effect.provide(existingDirectory), Effect.runPromise),
      ).toBe(false)

      await peer.release()

      await expectHeldAtPath(locks, mode, filename)
    } finally {
      locks.close()
    }
  },
)

test('a dedicated lock that stops waiting does not redirect the next hold of an idle file', async () => {
  const filename = join(directory, 'waiting')
  const locks = makeRetainedLocks('Exclusive', 1)

  try {
    await peer.hold(filename)

    await Effect.gen(function* () {
      const waiting = yield* Effect.forkChild(
        SqliteFileLock.hold(filename, 'Exclusive', Effect.void),
        { startImmediately: true },
      )

      yield* Effect.promise(peer.release)

      requireHold(locks.reserve, filename)()

      yield* Effect.promise(() => peer.hold(filename))

      yield* TestClock.adjust('25 millis')

      yield* Fiber.interrupt(waiting)
    }).pipe(Effect.provide([existingDirectory, TestClock.layer()]), Effect.runPromise)

    await peer.release()

    await expectHeldAtPath(locks, 'Exclusive', filename)
  } finally {
    locks.close()
  }
})

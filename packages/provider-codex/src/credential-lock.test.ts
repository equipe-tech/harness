import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Context, Deferred, Effect, Fiber, Layer } from 'effect'

import { CredentialLock } from './credential-lock.ts'

const connection = (filename: string) =>
  Effect.map(
    Layer.build(CredentialLock.layerFile(filename, 0).pipe(Layer.provide(BunFileSystem.layer))),
    Context.get(CredentialLock),
  )

test('releases the file lock when its holder is interrupted', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'credential-lock-'))

  try {
    const observed = await Effect.runPromise(
      Effect.gen(function* () {
        const filename = join(directory, 'chatgpt.lock')
        const holder = yield* connection(filename)
        const other = yield* connection(filename)
        const entered = yield* Deferred.make<void>()

        const holding = yield* holder
          .exclusive(() => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)))
          .pipe(Effect.forkChild({ startImmediately: true }))

        yield* Deferred.await(entered)

        const whileHeld = yield* Effect.flip(other.exclusive(() => Effect.void))

        yield* Fiber.interrupt(holding)

        return {
          whileHeld,
          afterInterrupt: yield* other.exclusive(() => Effect.succeed('acquired')),
        }
      }).pipe(Effect.scoped),
    )

    expect(observed.whileHeld).toMatchObject({ _tag: 'StoreUnavailable', reason: 'LockTimeout' })
    expect(observed.afterInterrupt).toBe('acquired')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('fails with LockFailed and keeps the connection usable when the commit is refused', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'credential-lock-'))

  const filename = join(directory, 'chatgpt.lock')

  try {
    const observed = await Effect.runPromise(
      Effect.gen(function* () {
        const lock = yield* connection(filename)

        yield* lock.exclusive(() => Effect.void)

        const reader = yield* Effect.acquireRelease(
          Effect.sync(() => new Database(filename)),
          (database) => Effect.sync(() => database.close()),
        )

        reader.run('BEGIN')

        reader.query('SELECT count(*) FROM sign_outs').get()

        const refused = yield* Effect.result(lock.exclusive(({ increment }) => increment))

        reader.run('COMMIT')

        return { refused, signOuts: yield* lock.exclusive(({ read }) => read) }
      }).pipe(Effect.scoped),
    )

    expect(observed.refused).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'StoreUnavailable', reason: 'LockFailed' },
    })

    expect(observed.signOuts).toBe(0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

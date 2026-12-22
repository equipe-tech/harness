import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Clock, Duration, Effect, FileSystem } from 'effect'

import { waitForServer } from './service-startup.ts'

const previous = 1

type Job = { readonly running: boolean; readonly published?: boolean }

const observe = (job: (seconds: number) => Job) => {
  let nanos = 0n

  const clock = Clock.Clock.of({
    currentTimeMillisUnsafe: () => Number(nanos / 1_000_000n),
    currentTimeMillis: Effect.sync(() => Number(nanos / 1_000_000n)),
    currentTimeNanosUnsafe: () => nanos,
    currentTimeNanos: Effect.sync(() => nanos),
    monotonicTimeNanosUnsafe: () => nanos,
    monotonicTimeNanos: Effect.sync(() => nanos),
    sleep: (duration) =>
      Effect.sync(() => {
        nanos += Duration.toNanosUnsafe(duration)
      }),
  })

  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
    const database = join(home, 'threads.sqlite')
    const state = { pid: process.pid, url: 'http://127.0.0.1:1', socket: join(home, 'server.sock') }

    const inspect = Effect.gen(function* () {
      const { running, published } = job(Number(nanos / 1_000_000_000n))

      if (published) {
        yield* fs.writeFileString(`${database}.server.json`, JSON.stringify(state), { mode: 0o600 })
      }

      return { loaded: true, pid: running ? process.pid : 0 }
    }).pipe(Effect.orDie)

    const outcome = yield* waitForServer({ inspect }, database, previous).pipe(
      Effect.match({ onSuccess: () => 'ready', onFailure: ({ message }) => message }),
    )

    return { outcome, seconds: Number(nanos / 1_000_000_000n) }
  }).pipe(
    Effect.provideService(Clock.Clock, clock),
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.runPromise,
  )
}

test('a blocked first launch and a slow database update still end in a confirmed start', async () => {
  const { outcome, seconds } = await observe((at) => ({
    running: at >= 10,
    published: at >= 120,
  }))

  expect({ outcome, seconds }).toEqual({ outcome: 'ready', seconds: 120 })
})

test('a service that never runs fails after 30 seconds', async () => {
  expect(await observe(() => ({ running: false }))).toEqual({
    outcome: 'Could not confirm startup. Check harness service status and the server port.',
    seconds: 30,
  })
})

test('a service that keeps crashing fails once it has spent 30 seconds stopped', async () => {
  expect(await observe((at) => ({ running: at % 11 === 10 }))).toEqual({
    outcome: 'Could not confirm startup. Check harness service status and the server port.',
    seconds: 33,
  })
})

test('a live service that never publishes is reported as still starting after 10 minutes', async () => {
  expect(await observe(() => ({ running: true }))).toEqual({
    outcome:
      'The Harness service is still starting. Check harness service status in a few minutes.',
    seconds: 600,
  })
})

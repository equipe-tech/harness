import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Clock, Duration, Effect, FileSystem } from 'effect'
import { TestClock } from 'effect/testing'

import { waitForServer } from './service-startup.ts'

const previous = process.pid === 1 ? 2 : 1

type Job = {
  readonly running: boolean
  readonly published?: boolean
  readonly pid?: number
  readonly delay?: Duration.Input
}

const observe = (job: (seconds: number) => Job) =>
  Effect.gen(function* () {
    const clock = yield* TestClock.make()
    const seconds = () => Math.floor(clock.currentTimeMillisUnsafe() / 1000)
    let inspections = 0

    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
    const database = join(home, 'threads.sqlite')
    const state = { pid: process.pid, url: 'http://127.0.0.1:1', socket: join(home, 'server.sock') }

    const publish = fs.writeFileString(`${database}.server.json`, JSON.stringify(state), {
      mode: 0o600,
    })

    if (job(0).published) {
      yield* publish
    }

    const inspect = Effect.gen(function* () {
      const { running, published, pid = process.pid, delay } = job(seconds())

      inspections++

      if (delay) {
        yield* clock.adjust(delay)
      }

      if (published) {
        yield* publish
      }

      return { loaded: true, pid: running ? pid : 0 }
    }).pipe(Effect.orDie)

    const outcome = yield* waitForServer({ inspect }, database, previous).pipe(
      Effect.provideService(Clock.Clock, {
        ...clock,
        sleep: (duration) =>
          Duration.toMillis(duration) <= 1000 ? clock.adjust(duration) : clock.sleep(duration),
      }),
      Effect.match({ onSuccess: () => 'ready', onFailure: ({ message }) => message }),
    )

    return { outcome, seconds: seconds(), inspections }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

test('a blocked first launch and a slow database update still end in a confirmed start', async () => {
  const { outcome, seconds, inspections } = await observe((at) => ({
    running: at >= 10,
    published: at >= 120,
  }))

  expect({ outcome, seconds }).toEqual({ outcome: 'ready', seconds: 120 })
  expect(inspections).toBeLessThan(150)
})

test('a service that never runs fails after 30 seconds', async () => {
  expect(await observe(() => ({ running: false }))).toMatchObject({
    outcome: 'Could not confirm startup. Check harness service status and the server port.',
    seconds: 30,
  })
})

test('a service that keeps crashing fails once it has spent 30 seconds stopped', async () => {
  expect(await observe((at) => ({ running: at % 11 === 10 }))).toMatchObject({
    outcome: 'Could not confirm startup. Check harness service status and the server port.',
    seconds: 33,
  })
})

test('a live service that never publishes is reported as still starting after 10 minutes', async () => {
  expect(await observe(() => ({ running: true }))).toMatchObject({
    outcome:
      'The Harness service is still starting. Check harness service status in a few minutes.',
    seconds: 600,
  })
})

test('ignores a live publication until it matches the manager PID', async () => {
  const observed = await observe((at) => ({
    running: true,
    pid: at < 5 ? process.pid + 10 : process.pid,
    published: true,
  }))

  expect(observed).toMatchObject({ outcome: 'ready', seconds: 5 })
})

test('a matching inspection that finishes after the deadline cannot confirm startup', async () => {
  const result = await observe(() => ({ running: true, published: true, delay: '601 seconds' }))

  expect(result.outcome).toBe(
    'The Harness service is still starting. Check harness service status in a few minutes.',
  )
})

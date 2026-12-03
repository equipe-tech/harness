import { beforeAll, expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { Effect } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { checkCli } from './claude-process.ts'

let reason: string | undefined

beforeAll(async () => {
  reason = await Effect.runPromise(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      return yield* checkCli(spawner, {
        command: process.execPath,
        args: [new URL('./claude-stub.fixture.ts', import.meta.url).pathname],
        cwd: process.cwd(),
        env: { STUB_VERSION: '2.1.264' },
      }).pipe(
        Effect.flip,
        Effect.map((error) => error.reason),
      )
    }).pipe(Effect.provide(BunServices.layer)),
  )
})

test('rejects a CLI older than the supported protocol', () => {
  expect(reason).toBe('UnsupportedCli')
})

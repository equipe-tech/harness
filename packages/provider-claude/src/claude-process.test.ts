import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Effect, FileSystem, PlatformError } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { startProcess } from './claude-process.ts'
import { request } from './provider-claude.fixture.ts'

test('a missing model executable is unavailable but a busy spawn can be retried', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const cwd = yield* fs.makeTempDirectoryScoped()
    const owner = yield* Effect.scope

    const command = {
      command: join(cwd, 'absent-claude'),
      args: [],
      env: {},
      cwd,
      cacheTtl: '1h',
    } as const

    const launch = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
      Effect.flip(startProcess(spawner, fs, owner, command, request([])))

    const busy = ChildProcessSpawner.make(() =>
      Effect.fail(
        PlatformError.systemError({ _tag: 'Busy', module: 'ChildProcess', method: 'spawn' }),
      ),
    )

    expect((yield* launch(yield* ChildProcessSpawner.ChildProcessSpawner)).reason).toBe(
      'ProviderUnavailable',
    )

    expect((yield* launch(busy)).reason).toBe('TransportFailed')
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

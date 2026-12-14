import { homedir } from 'node:os'
import { join } from 'node:path'

import { BunRuntime, BunServices } from '@effect/platform-bun'
import { localDatabase } from '@harness/server/local-connection'
import { withLocalServer } from '@harness/server/local-server'
import { Console, Effect, Redacted, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import electron from 'electron'

import { attach } from './attach.ts'

const executable = Schema.decodeUnknownSync(Schema.NonEmptyString)(electron)
const desktop = join(import.meta.dir, '..')

const fail = (message: string) =>
  Effect.gen(function* () {
    process.exitCode = 1

    yield* Console.error(message)
  })

const launch = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const database = yield* localDatabase
  const profile = new Bun.CryptoHasher('sha256').update(database).digest('hex')
  const directory = join(homedir(), '.harness', 'desktop', profile)

  const open = (link: Redacted.Redacted<string>) =>
    spawner
      .exitCode(
        ChildProcess.make(executable, [desktop, `--user-data-dir=${directory}`], {
          stdin: Stream.make(Redacted.value(link)).pipe(Stream.encodeText),
          stdout: 'inherit',
          stderr: 'inherit',
          detached: false,
        }),
      )
      .pipe(
        Effect.flatMap((code) =>
          code === 0 ? Effect.void : fail(`Electron exited with code ${code}.`),
        ),
        Effect.catch(() => fail('Could not start Electron. Run bun run desktop again.')),
      )

  yield* withLocalServer((url, link) =>
    Effect.andThen(
      Console.log(`Harness: ${url} (stops when you quit the desktop app)`),
      open(link),
    ),
  ).pipe(
    Effect.catchTag('ServerOwnershipError', (error) =>
      error.reason === 'Owned'
        ? Effect.flatMap(attach, ({ link }) => open(link))
        : fail(error.message),
    ),
    Effect.catchTags({
      UntrustedServerFile: (error) => fail(error.message),
      ServerNotRunning: () =>
        fail('Could not pair with the running Harness server. Check the server and try again.'),
    }),
    Effect.catch((error) =>
      fail(
        `Could not start the Harness server (${error._tag}). Check HARNESS_DATABASE and HARNESS_PORT.`,
      ),
    ),
  )
})

BunRuntime.runMain(launch.pipe(Effect.provide(BunServices.layer)))

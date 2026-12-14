import { homedir } from 'node:os'
import { join } from 'node:path'

import { BunRuntime, BunServices } from '@effect/platform-bun'
import { localDatabase } from '@harness/server/local-connection'
import { withLocalServer } from '@harness/server/local-server'
import type { Cause } from 'effect'
import { Console, Effect, Queue, Redacted, Schema, Stream } from 'effect'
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

  const input = yield* Queue.unbounded<string, Cause.Done>()

  const child = yield* spawner.spawn(
    ChildProcess.make(executable, [desktop, `--user-data-dir=${directory}`], {
      stdin: Stream.fromQueue(input).pipe(Stream.encodeText),
      stdout: 'pipe',
      stderr: 'inherit',
      detached: false,
    }),
  )

  const send = (link: Redacted.Redacted<string>, socket: string) =>
    Queue.offer(input, JSON.stringify({ link: Redacted.value(link), socket })).pipe(
      Effect.andThen(Queue.end(input)),
      Effect.asVoid,
    )

  const connect = withLocalServer((url, link, socket) =>
    Effect.gen(function* () {
      yield* Console.log(`Harness: ${url} (stops when you quit the desktop app)`)

      yield* send(link, socket)

      return yield* Effect.never
    }),
  ).pipe(
    Effect.catchIf(
      (error) => error._tag === 'ServerOwnershipError' && error.reason === 'Owned',
      () => Effect.flatMap(attach, ({ link, socket }) => send(link, socket)),
    ),
  )

  const requests = child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter((line) => line === 'connect'),
    Stream.runForEach(() => connect),
    Effect.andThen(Effect.never),
  )

  yield* Effect.raceFirst(child.exitCode, requests).pipe(
    Effect.flatMap((code) =>
      code === 0 ? Effect.void : fail(`Electron exited with code ${code}.`),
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

BunRuntime.runMain(
  launch.pipe(
    Effect.scoped,
    Effect.catchTag('PlatformError', () =>
      fail('Could not start Electron. Run bun run desktop again.'),
    ),
    Effect.provide(BunServices.layer),
  ),
)

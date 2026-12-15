import { BunRuntime, BunServices } from '@effect/platform-bun'
import { withLocalServer } from '@harness/server/local-server'
import { Effect, FileSystem, Stdio, Stream } from 'effect'

import { connectDesktop, desktopProfile } from './desktop-server.ts'

const sidecar = Effect.gen(function* () {
  const io = yield* Stdio.Stdio
  const [directory, flag] = yield* io.args

  if (directory === 'server' && flag === '--quiet') {
    return yield* withLocalServer(() => Effect.never)
  }

  if (directory) {
    process.chdir(directory)
  }

  const profile = yield* desktopProfile
  const fs = yield* FileSystem.FileSystem

  yield* fs.makeDirectory(profile, { recursive: true, mode: 0o700 })

  const reply = (line: string) =>
    Stream.make(`desktop:${line}\n`).pipe(Stream.encodeText, Stream.run(io.stdout()), Effect.orDie)

  yield* reply(JSON.stringify(profile))

  yield* connectDesktop(io.stdin, Bun.main, reply)
})

BunRuntime.runMain(sidecar.pipe(Effect.scoped, Effect.provide(BunServices.layer)), {
  disableErrorReporting: true,
})

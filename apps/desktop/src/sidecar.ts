import { BunRuntime, BunServices } from '@effect/platform-bun'
import { Effect, FileSystem, Queue, Stdio, Stream } from 'effect'

import { connectDesktop, desktopProfile } from './desktop-server.ts'

const sidecar = Effect.gen(function* () {
  const io = yield* Stdio.Stdio
  const [directory] = yield* io.args

  if (directory) {
    process.chdir(directory)
  }

  const profile = yield* desktopProfile
  const fs = yield* FileSystem.FileSystem

  yield* fs.makeDirectory(profile, { recursive: true, mode: 0o700 })

  const reply = (line: string) =>
    Stream.make(`desktop:${line}\n`).pipe(Stream.encodeText, Stream.run(io.stdout()), Effect.orDie)

  yield* reply(JSON.stringify(profile))

  const requests = yield* Queue.sliding<void>(1)

  const listen = io.stdin.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter((line) => line === 'connect'),
    Stream.runForEach(() => Queue.offer(requests, undefined)),
  )

  const serve = Queue.take(requests).pipe(Effect.andThen(connectDesktop(reply)), Effect.forever)

  yield* Effect.raceFirst(listen, serve)
})

BunRuntime.runMain(sidecar.pipe(Effect.scoped, Effect.provide(BunServices.layer)), {
  disableErrorReporting: true,
})

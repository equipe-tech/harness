import { isAbsolute } from 'node:path'

import { runQuietServer } from '@harness/server/local-server'
import { Data, Effect, FileSystem, Stdio, Stream } from 'effect'

import { connectDesktop, desktopProfile } from './desktop-server.ts'

class InvalidSidecarArguments extends Data.TaggedError('InvalidSidecarArguments')<{
  readonly args: ReadonlyArray<string>
}> {}

const sidecarCommand = (args: ReadonlyArray<string>) => {
  const [noEnvFile, noInstall, , ...bunArguments] = args
  const registeredWithBun = noEnvFile === '--no-env-file' && noInstall === '--no-install'
  const [first, flag, ...rest] = registeredWithBun ? bunArguments : args

  if (first === 'server' && flag === '--quiet' && rest.length === 0) {
    return Effect.succeed({ _tag: 'Serve' as const })
  }

  if (flag === undefined && (first === undefined || isAbsolute(first))) {
    return Effect.succeed({ _tag: 'Connect' as const, directory: first })
  }

  return Effect.fail(new InvalidSidecarArguments({ args }))
}

export const sidecarSession = Effect.gen(function* () {
  const io = yield* Stdio.Stdio
  const command = yield* sidecarCommand(yield* io.args)

  if (command._tag === 'Serve') {
    return yield* runQuietServer
  }

  if (command.directory) {
    process.chdir(command.directory)
  }

  const profile = yield* desktopProfile
  const fs = yield* FileSystem.FileSystem

  yield* fs.makeDirectory(profile, { recursive: true, mode: 0o700 })

  const reply = (line: string) =>
    Stream.make(`desktop:${line}\n`).pipe(Stream.encodeText, Stream.run(io.stdout()), Effect.orDie)

  yield* reply(JSON.stringify(profile))

  yield* connectDesktop(io.stdin, Bun.main, reply)
})

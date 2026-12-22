import { dirname, isAbsolute } from 'node:path'

import { runQuietServer } from '@harness/server/local-server'
import { Data, Effect, FileSystem, Option, Stdio, Stream } from 'effect'

import { connectDesktop, desktopProfile } from './desktop-server.ts'

class InvalidSidecarArguments extends Data.TaggedError('InvalidSidecarArguments')<{
  readonly args: ReadonlyArray<string>
}> {}

const registeredScript = '/server/server.js'

const belongsToInstallation = Effect.fnUntraced(
  function* (script: string) {
    const fs = yield* FileSystem.FileSystem
    const registered = yield* fs.stat(script.slice(0, -registeredScript.length))
    const installed = yield* fs.stat(dirname(process.execPath))

    return (
      registered.dev === installed.dev &&
      Option.exists(registered.ino, (ino) => Option.contains(installed.ino, ino))
    )
  },
  Effect.orElseSucceed(() => false),
)

const serverArguments = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
  const [noEnvFile, noInstall, script = '', ...rest] = args

  const registered =
    noEnvFile === '--no-env-file' &&
    noInstall === '--no-install' &&
    script.endsWith(registeredScript) &&
    (yield* belongsToInstallation(script))

  return registered ? rest : args
})

const sidecarCommand = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
  const [first, flag, ...rest] = yield* serverArguments(args)

  if (first === 'server' && flag === '--quiet' && rest.length === 0) {
    return { _tag: 'Serve' as const }
  }

  if (flag === undefined && (first === undefined || isAbsolute(first))) {
    return { _tag: 'Connect' as const, directory: first }
  }

  return yield* new InvalidSidecarArguments({ args })
})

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

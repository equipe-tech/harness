import { Effect, Option, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { gh } from './github-cli.ts'

export const minimumGitHubCli = '2.81.0'

const versionLine = /^gh version (\d+\.\d+\.\d+)/u

export const olderVersion = (version: string, other: string) => Bun.semver.order(version, other) < 0

export const gitHubCliVersion = (command: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(gh(command, ['--version'], 'stdout'))
    const output = yield* Stream.mkString(child.stdout.pipe(Stream.decodeText()))

    yield* child.exitCode

    return Option.fromUndefinedOr(versionLine.exec(output)?.[1])
  }).pipe(Effect.scoped)

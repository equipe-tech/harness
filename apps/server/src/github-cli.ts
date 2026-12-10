import { Effect, Option, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { unavailable } from './workspace-unavailable.ts'

export const gitHubHost = 'github.com'

export const gh = (
  command: string,
  args: ReadonlyArray<string>,
  output: 'stdout' | 'stderr',
  options: { readonly processGroup?: boolean } = {},
) =>
  ChildProcess.make(command, [...args], {
    extendEnv: true,
    env: { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GIT_TERMINAL_PROMPT: '0' },
    stdin: 'ignore',
    ...(output === 'stdout' ? { stderr: 'ignore' } : { stdout: 'ignore' }),
    detached: options.processGroup === true,
    killSignal: 'SIGKILL',
  })

export const gitHubApi = (command: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    return <A>(
      path: string,
      fields: ReadonlyArray<string>,
      decode: (output: string) => Option.Option<A>,
    ) =>
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          gh(
            command,
            [
              'api',
              '--method',
              'GET',
              path,
              '--hostname',
              gitHubHost,
              ...fields.flatMap((field) => ['-f', field]),
            ],
            'stdout',
          ),
        )

        const output = yield* Stream.mkString(child.stdout.pipe(Stream.decodeText()))
        const code = yield* child.exitCode

        return code === 0 ? decode(output) : Option.none()
      }).pipe(
        Effect.scoped,
        Effect.mapError(unavailable),
        Effect.flatMap((value) => Effect.fromOption(value).pipe(Effect.mapError(unavailable))),
        Effect.timeoutOrElse({
          duration: '30 seconds',
          orElse: () => Effect.fail(unavailable()),
        }),
      )
  })

const remoteRepository =
  /^(?:(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?github\.com(?::\d+)?\/|(?:[^@/:\s]+@)?github\.com:)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/u

export const gitHubRemote = (url: string) => {
  const match = remoteRepository.exec(url)

  return match?.[1] === undefined || match[2] === undefined
    ? undefined
    : { owner: match[1], name: match[2] }
}

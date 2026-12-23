import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Option, Schema, Stream } from 'effect'
import type { Redacted } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { unavailable } from './workspace-unavailable.ts'

export const gitHubHost = 'github.com'

const nonInteractive = {
  GH_PROMPT_DISABLED: '1',
  GH_NO_UPDATE_NOTIFIER: '1',
  GIT_TERMINAL_PROMPT: '0',
}

export const gh = (
  command: string,
  args: ReadonlyArray<string>,
  output: 'stdout' | 'stderr' | 'both',
  options: {
    readonly processGroup?: boolean
    readonly token?: Redacted.Redacted<string> | undefined
    readonly input?: string
  } = {},
) =>
  ChildProcess.make(command, [...args], {
    extendEnv: true,
    env:
      options.token === undefined
        ? nonInteractive
        : { ...nonInteractive, GH_HOST: gitHubHost, GH_TOKEN: options.token, GH_DEBUG: '' },
    stdin: options.input === undefined ? 'ignore' : Stream.encodeText(Stream.make(options.input)),
    stdout: output === 'stderr' ? 'ignore' : 'pipe',
    stderr: output === 'stdout' ? 'ignore' : 'pipe',
    detached: options.processGroup === true,
    killSignal: 'SIGKILL',
  })

export const gitHubApi = (command: string, token?: Redacted.Redacted<string>) =>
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
            { token },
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

const decodeToken = Schema.decodeOption(
  Schema.RedactedFromValue(Schema.Trim.check(Schema.isPattern(/^[!-~]+$/u)), {
    disallowEncode: true,
  }),
)

const decodeUser = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ login: Schema.NonEmptyString })),
)

const invalidAccount = () => new WorkspaceError({ reason: 'InvalidAccount' })

export const gitHubToken = (command: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const child = yield* spawner.spawn(
      gh(command, ['auth', 'token', '--hostname', gitHubHost], 'stdout'),
    )

    const token = decodeToken(yield* Stream.mkString(child.stdout.pipe(Stream.decodeText())))
    const code = yield* child.exitCode

    if (code !== 0 || Option.isNone(token)) {
      return yield* invalidAccount()
    }

    return token.value
  }).pipe(Effect.scoped)

export const gitHubSession = (command: string, login?: string) =>
  Effect.gen(function* () {
    const token = yield* gitHubToken(command)
    const api = yield* gitHubApi(command, token)

    if (login !== undefined) {
      const user = yield* api('user', [], decodeUser)

      if (user.login !== login) {
        return yield* invalidAccount()
      }
    }

    return { api, token }
  }).pipe(
    Effect.catchTag('PlatformError', () => Effect.fail(unavailable())),
    Effect.timeoutOrElse({ duration: '30 seconds', orElse: () => Effect.fail(unavailable()) }),
  )

const remoteRepository =
  /^(?:(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?github\.com(?::\d+)?\/|(?:[^@/:\s]+@)?github\.com:)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/u

export const gitHubRemote = (url: string) => {
  const match = remoteRepository.exec(url)

  return match?.[1] === undefined || match[2] === undefined
    ? undefined
    : { owner: match[1], name: match[2] }
}

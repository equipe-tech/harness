import { GitHubSignIn, GitHubStatus } from '@harness/contracts/github-connection'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Option, Queue, Schedule, Schema, Semaphore, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { gh, gitHubHost as host } from './github-cli.ts'
import { unavailable } from './workspace-unavailable.ts'

const signInCode = /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/u

const signInLink = /https:\/\/\S+/u

const signedInLogin = /Logged in as (\S+)/u

const AuthStatus = Schema.Struct({
  hosts: Schema.Record(
    Schema.String,
    Schema.Array(
      Schema.Struct({ state: Schema.String, active: Schema.Boolean, login: Schema.String }),
    ),
  ),
})

const decodeAuthStatus = Schema.decodeUnknownOption(Schema.fromJsonString(AuthStatus))

const gitHubStatus = (output: string) =>
  Option.map(decodeAuthStatus(output), ({ hosts }) => {
    const account = (hosts[host] ?? []).find(({ active, login }) => active && login !== '')

    return account === undefined
      ? GitHubStatus.cases.SignedOut.make({})
      : GitHubStatus.cases.SignedIn.make({
          login: account.login,
          ready: account.state === 'success',
        })
  })

const gitHubPrompt = (lines: ReadonlyArray<string>) => {
  const code = lines.map((line) => signInCode.exec(line)?.[0]).find((match) => match !== undefined)
  const url = lines.map((line) => signInLink.exec(line)?.[0]).find((match) => match !== undefined)

  return code === undefined || url === undefined
    ? Option.none()
    : Option.some(GitHubSignIn.cases.Prompted.make({ url, code }))
}

const activeLogin = (login: string) => (current: GitHubStatus) =>
  current._tag === 'SignedIn' && current.ready && current.login === login

export const requireGitHubLogin = (
  status: Effect.Effect<GitHubStatus, WorkspaceError>,
  login: string,
) =>
  status.pipe(
    Effect.filterOrFail(activeLogin(login), () => new WorkspaceError({ reason: 'InvalidAccount' })),
  )

export const listForGitHubLogin =
  <A>(
    status: Effect.Effect<GitHubStatus, WorkspaceError>,
    list: (login?: string) => Effect.Effect<A, WorkspaceError>,
  ) =>
  (request: { readonly login: string } | undefined) =>
    request === undefined
      ? list()
      : list(request.login).pipe(Effect.tap(requireGitHubLogin(status, request.login)))

export class GitHubConnection extends Context.Service<
  GitHubConnection,
  {
    readonly status: Effect.Effect<GitHubStatus, WorkspaceError>
    readonly connect: Stream.Stream<GitHubSignIn, WorkspaceError>
  }
>()('@harness/server/GitHubConnection') {
  static readonly readOnly = (status: GitHubStatus) =>
    Layer.succeed(GitHubConnection, {
      status: Effect.succeed(status),
      connect: Stream.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    })

  static readonly make = (command: string) =>
    Layer.effect(
      GitHubConnection,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const signIns = yield* Semaphore.make(1)

        const status = Effect.gen(function* () {
          const child = yield* spawner.spawn(
            gh(
              command,
              ['auth', 'status', '--json', 'hosts', '--hostname', host, '--active'],
              'stdout',
            ),
          )

          const output = yield* Stream.mkString(child.stdout.pipe(Stream.decodeText()))

          yield* child.exitCode

          return yield* Effect.fromOption(gitHubStatus(output))
        }).pipe(
          Effect.scoped,
          Effect.catchTag('PlatformError', (error) =>
            error.reason._tag === 'NotFound'
              ? Effect.succeed(GitHubStatus.cases.Missing.make({}))
              : Effect.fail(unavailable()),
          ),
          Effect.catchTag('NoSuchElementError', () => Effect.fail(unavailable())),
          Effect.timeoutOrElse({
            duration: '15 seconds',
            orElse: () => Effect.fail(unavailable()),
          }),
        )

        const login = (queue: Queue.Enqueue<GitHubSignIn, WorkspaceError>) =>
          Effect.gen(function* () {
            const lines: Array<string> = []
            let prompted = false
            let login: string | undefined

            const child = yield* spawner.spawn(
              gh(command, ['auth', 'login', '--web', '--hostname', host], 'stderr'),
            )

            yield* child.stderr.pipe(
              Stream.decodeText(),
              Stream.splitLines,
              Stream.runForEach((line) => {
                login = signedInLogin.exec(line)?.[1] ?? login

                if (prompted) {
                  return Effect.void
                }

                lines.push(line)

                return Option.match(gitHubPrompt(lines), {
                  onNone: () => Effect.void,
                  onSome: (prompt) => {
                    prompted = true

                    return Queue.offer(queue, prompt)
                  },
                })
              }),
            )

            const code = yield* child.exitCode

            return code === 0 ? login : undefined
          }).pipe(Effect.scoped, Effect.mapError(unavailable))

        const verified = (login: string) =>
          status.pipe(
            Effect.retry({ times: 2, schedule: Schedule.spaced('1 second') }),
            Effect.filterOrFail(activeLogin(login), unavailable),
          )

        const connect = Stream.callback<GitHubSignIn, WorkspaceError>((queue) =>
          Effect.gen(function* () {
            const signedIn = yield* login(queue)

            if (signedIn === undefined) {
              return yield* Effect.fail(unavailable())
            }

            yield* verified(signedIn)

            yield* Queue.offer(queue, GitHubSignIn.cases.SignedIn.make({ login: signedIn }))

            yield* Queue.end(queue)
          }).pipe(
            signIns.withPermits(1),
            Effect.catch((error) => Queue.fail(queue, error)),
          ),
        )

        return { status, connect }
      }),
    )

  static readonly layer = GitHubConnection.make('gh')
}

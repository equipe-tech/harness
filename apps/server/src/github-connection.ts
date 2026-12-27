import { GitHubSignIn, GitHubStatus } from '@harness/contracts/github-connection'
import type { GitHubUsage } from '@harness/contracts/github-connection'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import {
  Array as Arr,
  Context,
  Effect,
  Layer,
  Option,
  Queue,
  Schedule,
  Schema,
  Semaphore,
  Stream,
} from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { gitHubCliVersion, minimumGitHubCli, olderVersion } from './github-cli-version.ts'
import { gh, gitHubApi, gitHubHost as host } from './github-cli.ts'
import { gitHubTokenVariable, missingScopes, workflowScope } from './github-scopes.ts'
import { decodeGitHubUsage } from './github-usage.ts'
import { unavailable } from './workspace-unavailable.ts'

const signInCode = /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/u

const signInLink = /https:\/\/\S+/u

const signedInLogin = /Logged in as (\S+)/u

const AuthStatus = Schema.Struct({
  hosts: Schema.Record(
    Schema.String,
    Schema.Array(
      Schema.Struct({
        state: Schema.String,
        active: Schema.Boolean,
        login: Schema.String,
        tokenSource: Schema.optionalKey(Schema.String),
        scopes: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
})

const decodeAuthStatus = Schema.decodeUnknownOption(Schema.fromJsonString(AuthStatus))

const gitHubStatus = (output: string) =>
  Option.map(decodeAuthStatus(output), ({ hosts }) => {
    const account = (hosts[host] ?? []).find(({ active, login }) => active && login !== '')

    if (account === undefined) {
      return GitHubStatus.cases.SignedOut.make({})
    }

    const missing = missingScopes(account.scopes ?? '')
    const variable = gitHubTokenVariable(account.tokenSource ?? '')

    return GitHubStatus.cases.SignedIn.make({
      login: account.login,
      ready: account.state === 'success',
      ...(Arr.isReadonlyArrayNonEmpty(missing) && { missingScopes: missing }),
      ...(variable !== undefined && { tokenVariable: variable }),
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

type SignedIn = Extract<GitHubStatus, { readonly _tag: 'SignedIn' }>

const grantable =
  (login: string) =>
  (status: GitHubStatus): status is SignedIn =>
    activeLogin(login)(status) && status._tag === 'SignedIn' && status.tokenVariable === undefined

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
    readonly usage: Effect.Effect<GitHubUsage, WorkspaceError>
    readonly connect: Stream.Stream<GitHubSignIn, WorkspaceError>
    readonly grant: (login: string) => Stream.Stream<GitHubSignIn, WorkspaceError>
  }
>()('@harness/server/GitHubConnection') {
  static readonly readOnly = (status: GitHubStatus, usage?: GitHubUsage) =>
    Layer.succeed(GitHubConnection, {
      status: Effect.succeed(status),
      usage: usage === undefined ? Effect.fail(unavailable()) : Effect.succeed(usage),
      connect: Stream.fail(new WorkspaceError({ reason: 'ReadOnly' })),
      grant: () => Stream.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    })

  static readonly make = (command: string) =>
    Layer.effect(
      GitHubConnection,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const signIns = yield* Semaphore.make(1)
        const api = yield* gitHubApi(command)

        const version = gitHubCliVersion(command).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        )

        const status = Effect.gen(function* () {
          const child = yield* spawner.spawn(
            gh(
              command,
              ['auth', 'status', '--json', 'hosts', '--hostname', host, '--active'],
              'stdout',
            ),
          )

          const output = yield* Stream.mkString(child.stdout.pipe(Stream.decodeText()))

          const code = yield* child.exitCode
          const found = gitHubStatus(output)

          if (Option.isSome(found) || code === 0) {
            return yield* Effect.fromOption(found)
          }

          const installed = yield* Effect.flatMap(version, Effect.fromOption)

          return olderVersion(installed, minimumGitHubCli)
            ? GitHubStatus.cases.Outdated.make({ version: installed, minimum: minimumGitHubCli })
            : yield* unavailable()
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

        const authorize = (
          queue: Queue.Enqueue<GitHubSignIn, WorkspaceError>,
          args: ReadonlyArray<string>,
          expected?: string,
          confirmed: Effect.Effect<unknown, WorkspaceError> = Effect.void,
        ) =>
          Effect.gen(function* () {
            const lines: Array<string> = []
            let prompted = false
            let login = expected

            const child = yield* spawner.spawn(
              gh(command, ['auth', ...args, '--hostname', host], 'stderr'),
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

                    return confirmed.pipe(Effect.andThen(Queue.offer(queue, prompt)))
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

        const grantTo = (login: string) =>
          Effect.filterOrFail(
            status,
            grantable(login),
            () => new WorkspaceError({ reason: 'InvalidAccount' }),
          )

        const signIn = (
          start: (
            queue: Queue.Enqueue<GitHubSignIn, WorkspaceError>,
          ) => Effect.Effect<string | undefined, WorkspaceError>,
        ) =>
          Stream.callback<GitHubSignIn, WorkspaceError>((queue) =>
            Effect.gen(function* () {
              const signedIn = yield* start(queue)

              if (signedIn === undefined) {
                return yield* unavailable()
              }

              yield* verified(signedIn)

              yield* Queue.offer(queue, GitHubSignIn.cases.SignedIn.make({ login: signedIn }))

              yield* Queue.end(queue)
            }).pipe(
              signIns.withPermits(1),
              Effect.catch((error) => Queue.fail(queue, error)),
            ),
          )

        const connect = signIn((queue) =>
          authorize(queue, ['login', '--web', '--scopes', workflowScope]),
        )

        const grant = (login: string) =>
          signIn((queue) =>
            Effect.gen(function* () {
              const { missingScopes: missing } = yield* grantTo(login)

              return yield* authorize(
                queue,
                ['refresh', '--scopes', (missing ?? [workflowScope]).join(',')],
                login,
                grantTo(login),
              )
            }),
          )

        const usage = api('rate_limit', [], decodeGitHubUsage)

        return { status, usage, connect, grant }
      }),
    )

  static readonly layer = GitHubConnection.make('gh')
}

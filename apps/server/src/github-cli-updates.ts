import type { GitHubCli } from '@harness/contracts/github-connection'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Fiber, FileSystem, Layer, Option, Semaphore, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { gitHubCliReleases } from './github-cli-releases.ts'
import { gitHubCliVersion, minimumGitHubCli, olderVersion } from './github-cli-version.ts'
import { readOnly, unavailable } from './workspace-unavailable.ts'

const cellar = /^(.+)\/Cellar\/gh\//u

const brewEnvironment = {
  HOMEBREW_AUTO_UPDATE_SECS: '60',
  HOMEBREW_NO_ASK: '1',
  HOMEBREW_NO_ENV_HINTS: '1',
  NONINTERACTIVE: '1',
}

const cliState = (version: string, latest: string | null): GitHubCli['state'] => {
  if (olderVersion(version, minimumGitHubCli)) {
    return 'Outdated'
  }

  return latest !== null && olderVersion(version, latest) ? 'Available' : 'Current'
}

type Releases = (homebrew: boolean) => Effect.Effect<string | null>

export const currentGitHubCli: GitHubCli = {
  state: 'Current',
  version: null,
  minimum: minimumGitHubCli,
  latest: null,
  homebrew: false,
}

export class GitHubCliUpdates extends Context.Service<
  GitHubCliUpdates,
  {
    readonly status: Effect.Effect<GitHubCli, WorkspaceError>
    readonly update: Effect.Effect<GitHubCli, WorkspaceError>
  }
>()('@harness/server/GitHubCliUpdates') {
  static readonly readOnly = (status: GitHubCli) =>
    Layer.succeed(GitHubCliUpdates, { status: Effect.succeed(status), update: readOnly() })

  static readonly make = (command: string, releases: Releases) =>
    Layer.effect(
      GitHubCliUpdates,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const fs = yield* FileSystem.FileSystem
        const scope = yield* Effect.scope
        const updates = yield* Semaphore.make(1)

        const installation = Effect.gen(function* () {
          const path = Bun.which(command)

          if (path === null) {
            return { installed: false, brew: Bun.which('brew') }
          }

          const prefix = cellar.exec(yield* fs.realPath(path))?.[1]

          return { installed: true, brew: prefix === undefined ? null : `${prefix}/bin/brew` }
        })

        const version = gitHubCliVersion(command).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.map(Option.getOrNull),
          Effect.timeout('15 seconds'),
        )

        const status = Effect.gen(function* () {
          const { installed, brew } = yield* installation
          const homebrew = brew !== null

          if (!installed) {
            return {
              state: 'Missing' as const,
              version: null,
              minimum: minimumGitHubCli,
              latest: null,
              homebrew,
            }
          }

          const [current, latest] = yield* Effect.all([version, releases(homebrew)], {
            concurrency: 'unbounded',
          })

          return {
            state: current === null ? ('Current' as const) : cliState(current, latest),
            version: current,
            minimum: minimumGitHubCli,
            latest,
            homebrew,
          }
        }).pipe(Effect.mapError(unavailable))

        const homebrewUpdate = Effect.gen(function* () {
          const { installed, brew } = yield* installation

          if (brew === null) {
            return yield* new WorkspaceError({ reason: 'InvalidInput' })
          }

          const child = yield* spawner.spawn(
            ChildProcess.make(brew, [installed ? 'upgrade' : 'install', 'gh'], {
              extendEnv: true,
              env: brewEnvironment,
              stdin: 'ignore',
              stdout: 'ignore',
              stderr: 'pipe',
            }),
          )

          const output = yield* Stream.mkString(child.stderr.pipe(Stream.decodeText()))
          const code = yield* child.exitCode

          if (code !== 0) {
            yield* Effect.logWarning('Homebrew could not update the GitHub CLI.', output.trim())

            return yield* unavailable()
          }
        }).pipe(
          Effect.scoped,
          Effect.timeout('15 minutes'),
          Effect.catchTags({
            PlatformError: () => Effect.fail(unavailable()),
            TimeoutError: () => Effect.fail(unavailable()),
          }),
        )

        const update = Effect.gen(function* () {
          const before = yield* status

          if (before.state === 'Current') {
            return before
          }

          yield* homebrewUpdate

          return yield* status
        }).pipe(updates.withPermits(1), Effect.forkIn(scope), Effect.flatMap(Fiber.join))

        return { status, update }
      }),
    )

  static readonly layer = Layer.unwrap(
    Effect.map(gitHubCliReleases, (releases) => GitHubCliUpdates.make('gh', releases)),
  )
}

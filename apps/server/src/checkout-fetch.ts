import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { spawnGit } from '@harness/thread-runtime/git-executable'
import { Effect, Redacted } from 'effect'

import { localGit } from './checkout-repair-path.ts'
import { git, gitProcess } from './git-checkout.ts'
import { readGitOutput, stopGit } from './git-read.ts'

export const fetchSource = Effect.fnUntraced(
  function* (project: string) {
    const remote = yield* localGit(project, ['remote'])

    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(remote)) {
      return null
    }

    const url = yield* localGit(project, ['remote', 'get-url', remote])

    return {
      remote,
      url: Redacted.make(url),
      identity: new Bun.CryptoHasher('sha256').update(url).digest('hex'),
    }
  },
  Effect.orElseSucceed(() => null),
)

const unreachable = () => new WorkspaceError({ reason: 'RemoteUnavailable' })

type Source = NonNullable<Effect.Success<ReturnType<typeof fetchSource>>>

export type PublishFetch = <A, E>(
  update: Effect.Effect<A, E>,
) => Effect.Effect<A, E | WorkspaceError>

export const fetchCheckoutBranch = Effect.fnUntraced(
  function* (
    project: string,
    branch: string,
    { remote, url, repository }: Omit<Source, 'identity'> & { readonly repository?: string },
    publish: PublishFetch = (update) => update,
  ) {
    const alias = `harness-fetch-${crypto.randomUUID()}:`
    const env: NodeJS.ProcessEnv = gitProcess(project).env
    const index = Number(env.GIT_CONFIG_COUNT ?? 0)
    const tracking = `refs/remotes/${remote}/${branch}`
    const fetched = `refs/harness/fetches/${crypto.randomUUID()}`

    const previous = yield* git(project, ['rev-parse', '--verify', '--quiet', tracking]).pipe(
      Effect.orElseSucceed(() => ''),
    )

    yield* Effect.addFinalizer(() =>
      git(project, ['update-ref', '-d', fetched]).pipe(Effect.ignore),
    )

    const child = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          spawnGit(
            [
              '-c',
              'core.hooksPath=/dev/null',
              '-c',
              'fetch.prune=false',
              ...(repository ? ['-c', 'http.followRedirects=false'] : []),
              'fetch',
              '--no-prune',
              '--no-tags',
              '--no-write-fetch-head',
              '--no-recurse-submodules',
              '--no-auto-maintenance',
              '--refmap=',
              '--',
              alias,
              `refs/heads/${branch}:${fetched}`,
            ],
            {
              cwd: project,
              stdin: 'ignore',
              stdout: 'ignore',
              stderr: 'pipe',
              env: {
                ...env,
                LC_ALL: 'C',
                GIT_CONFIG_COUNT: String(index + 1),
                [`GIT_CONFIG_KEY_${index}`]: `url.${Redacted.value(url)}.insteadOf`,
                [`GIT_CONFIG_VALUE_${index}`]: alias,
              },
            },
          ),
        catch: unreachable,
      }),
      (process) => Effect.promise(() => stopGit(process)),
    )

    const [code, message] = yield* Effect.tryPromise({
      try: () => Promise.all([child.exited, child.stderr.text()]),
      catch: unreachable,
    })

    if (code !== 0) {
      return yield* message.includes("couldn't find remote ref")
        ? new WorkspaceError({ reason: 'RemoteBranchMissing' })
        : unreachable()
    }

    const commit = yield* git(project, ['rev-parse', '--verify', `${fetched}^{commit}`])

    yield* publish(readGitOutput(project, ['update-ref', '--no-deref', tracking, commit, previous]))

    return commit
  },
  Effect.scoped,
  Effect.retry({ times: 2, while: ({ _tag }) => _tag === 'GitFailure' }),
  Effect.catchTag('GitFailure', () => Effect.fail(unreachable())),
  Effect.timeoutOrElse({ duration: '45 seconds', orElse: () => Effect.fail(unreachable()) }),
)

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { spawnGit } from '@harness/thread-runtime/git-executable'
import { Effect, Redacted } from 'effect'

import { localGit } from './checkout-repair-path.ts'
import { git, gitProcess } from './git-checkout.ts'
import { readGitOutput, stopGit } from './git-read.ts'
import { refusedAccess, remoteStartAccess } from './remote-start-access.ts'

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

const fetchFailure = (message: string, remoteStart: boolean) => {
  if (message.includes("couldn't find remote ref")) {
    return new WorkspaceError({ reason: 'RemoteBranchMissing' })
  }

  return remoteStart && refusedAccess(message)
    ? new WorkspaceError({ reason: 'RepositoryUnavailable' })
    : unreachable()
}

const localAccess = { environment: {}, config: [] } as const

const withGitConfig = (
  env: NodeJS.ProcessEnv,
  config: ReadonlyArray<readonly [key: string, value: string]>,
): NodeJS.ProcessEnv => {
  const inherited = Number(env.GIT_CONFIG_COUNT ?? 0)

  return {
    ...env,
    GIT_CONFIG_COUNT: String(inherited + config.length),
    ...Object.fromEntries(
      config.flatMap(([key, value], index) => [
        [`GIT_CONFIG_KEY_${inherited + index}`, key],
        [`GIT_CONFIG_VALUE_${inherited + index}`, value],
      ]),
    ),
  }
}

type Source = NonNullable<Effect.Success<ReturnType<typeof fetchSource>>>

export type PublishFetch = <A, E>(
  update: Effect.Effect<A, E>,
) => Effect.Effect<A, E | WorkspaceError>

export const fetchCheckoutBranch = Effect.fnUntraced(
  function* (
    project: string,
    branch: string,
    { remote, url }: Omit<Source, 'identity'>,
    publish: PublishFetch = (update) => update,
    retain?: (commit: string) => Effect.Effect<void, WorkspaceError>,
  ) {
    const alias = `harness-fetch-${crypto.randomUUID()}:`
    const tracking = `refs/remotes/${remote}/${branch}`
    const fetched = `refs/harness/fetches/${crypto.randomUUID()}`

    const [access, previous] = yield* Effect.all(
      [
        retain ? remoteStartAccess(project, url) : Effect.succeed(localAccess),
        git(project, ['rev-parse', '--verify', '--quiet', tracking]).pipe(
          Effect.orElseSucceed(() => ''),
        ),
      ],
      { concurrency: 2 },
    )

    const env = withGitConfig({ ...gitProcess(project).env, LC_ALL: 'C', ...access.environment }, [
      [`url.${Redacted.value(url)}.insteadOf`, alias],
      ...access.config,
    ])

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
              env,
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
      return yield* fetchFailure(message, retain !== undefined)
    }

    const commit = yield* git(project, [
      ...(retain ? ['--no-replace-objects'] : []),
      'rev-parse',
      '--verify',
      `${fetched}^{commit}`,
    ])

    const update = readGitOutput(project, ['update-ref', '--no-deref', tracking, commit, previous])

    yield* publish(retain ? Effect.andThen(update, retain(commit)) : Effect.asVoid(update))

    return commit
  },
  Effect.scoped,
  Effect.retry({ times: 2, while: ({ _tag }) => _tag === 'GitFailure' }),
  Effect.catchTag('GitFailure', () => Effect.fail(unreachable())),
  Effect.timeoutOrElse({ duration: '45 seconds', orElse: () => Effect.fail(unreachable()) }),
)

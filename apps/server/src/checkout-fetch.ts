import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { spawnGit } from '@harness/thread-runtime/git-executable'
import { Effect, Redacted } from 'effect'

import { localGit } from './checkout-repair-path.ts'
import { gitProcess } from './git-checkout.ts'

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

export const fetchCheckoutBranch = Effect.fnUntraced(
  function* (project: string, branch: string, { remote, url }: Omit<Source, 'identity'>) {
    const alias = `harness-fetch-${crypto.randomUUID()}:`
    const env: NodeJS.ProcessEnv = gitProcess(project).env
    const index = Number(env.GIT_CONFIG_COUNT ?? 0)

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
              'refs/heads/' + branch + ':refs/remotes/' + remote + '/' + branch,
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
      (process) => Effect.sync(() => process.kill()),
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
  },
  Effect.scoped,
  Effect.timeoutOrElse({ duration: '45 seconds', orElse: () => Effect.fail(unreachable()) }),
)

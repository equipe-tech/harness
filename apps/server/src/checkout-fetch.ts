import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'

import { localGit } from './checkout-repair-path.ts'
import { gitProcess } from './git-checkout.ts'

export const fetchSource = Effect.fnUntraced(
  function* (project: string) {
    const remote = yield* localGit(project, ['remote'])

    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(remote)) {
      return null
    }

    const url = yield* localGit(project, ['remote', 'get-url', remote])

    return { remote, identity: new Bun.CryptoHasher('sha256').update(url).digest('hex') }
  },
  Effect.orElseSucceed(() => null),
)

const unreachable = () => new WorkspaceError({ reason: 'RemoteUnavailable' })

export const fetchCheckoutBranch = Effect.fnUntraced(
  function* (project: string, branch: string, remote: string) {
    const child = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          Bun.spawn(
            [
              'git',
              '-c',
              'core.hooksPath=/dev/null',
              '-c',
              'fetch.prune=false',
              '-c',
              'remote.' + remote + '.prune=false',
              'fetch',
              '--no-prune',
              '--no-tags',
              '--no-write-fetch-head',
              '--no-recurse-submodules',
              '--no-auto-maintenance',
              '--refmap=',
              '--',
              remote,
              'refs/heads/' + branch + ':refs/remotes/' + remote + '/' + branch,
            ],
            {
              cwd: project,
              stdin: 'ignore',
              stdout: 'ignore',
              stderr: 'pipe',
              env: { ...gitProcess(project).env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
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

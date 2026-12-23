import type { GitHubRemote } from '@harness/contracts/github-links'
import type { Checkout } from '@harness/contracts/workspace-rpc'
import { Effect, Option } from 'effect'

import { branchHead, readGitRefs, readGitRemotes, repositoryKey } from './checkout-refs.ts'
import { git, refExists } from './git-checkout.ts'
import type { BranchNamespace } from './git-checkout.ts'
import { gitHubRemote } from './github-cli.ts'

export const gitRemoteNames = (project: string) =>
  git(project, ['remote']).pipe(Effect.map((output) => output.split('\n').filter(Boolean)))

export const baseRemote = (project: string, base: string) =>
  Effect.gen(function* () {
    const names = yield* gitRemoteNames(project)

    const tracked = yield* git(project, ['config', '--get', `branch.${base}.remote`]).pipe(
      Effect.orElseSucceed(() => ''),
    )

    const fallback = names.length === 1 ? names[0] : 'origin'

    return Option.fromUndefinedOr(
      names.find((name) => name === tracked) ?? names.find((name) => name === fallback),
    )
  })

export const baseNamespace = (
  project: string,
  { base, fromRemote }: Extract<Checkout, { readonly _tag: 'NewWorktree' }>,
) =>
  Effect.gen(function* () {
    const local: BranchNamespace = 'refs/heads'

    if (fromRemote !== true) {
      return local
    }

    const remote = yield* baseRemote(project, base).pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    )

    if (Option.isNone(remote)) {
      return local
    }

    const tracking: BranchNamespace = `refs/remotes/${remote.value}`

    return (yield* refExists(project, `${tracking}/${base}`)) ? tracking : local
  })

const fetchesFrom = (project: string, remote: string, repository: GitHubRemote) =>
  git(project, ['remote', 'get-url', remote]).pipe(
    Effect.map((url) => {
      const found = gitHubRemote(url)

      return found !== undefined && repositoryKey(found) === repositoryKey(repository)
    }),
  )

export const branchRemote = (project: string, repository: GitHubRemote | undefined) =>
  repository === undefined
    ? Effect.succeed(Option.some('origin'))
    : gitRemoteNames(project).pipe(
        Effect.flatMap((names) =>
          Effect.findFirst(
            names.toSorted((left, right) => Number(right === 'origin') - Number(left === 'origin')),
            (remote) => fetchesFrom(project, remote, repository),
          ),
        ),
      )

export const followsRepository = (project: string, branch: string, repository: GitHubRemote) =>
  Effect.all([readGitRefs(project), readGitRemotes(project)]).pipe(
    Effect.map(([refs, remotes]) => {
      const head = branchHead(branch, refs, remotes, () => undefined)

      return (
        head.headBranch === branch &&
        head.repository !== null &&
        repositoryKey(head.repository) === repositoryKey(repository)
      )
    }),
  )

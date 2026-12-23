import type { GitHubRemote } from '@harness/contracts/github-links'
import { Effect, Option } from 'effect'

import { branchHead, readGitRefs, readGitRemotes, repositoryKey } from './checkout-refs.ts'
import { git } from './git-checkout.ts'
import { gitHubRemote } from './github-cli.ts'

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
    : git(project, ['remote']).pipe(
        Effect.flatMap((output) =>
          Effect.findFirst(
            output
              .split('\n')
              .filter(Boolean)
              .toSorted((left, right) => Number(right === 'origin') - Number(left === 'origin')),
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

import type { GitHubRemote } from '@harness/contracts/github-links'
import type { PullRequestHold } from '@harness/contracts/pull-request'
import { Semaphore } from 'effect'

import { repositoryKey } from './checkout-refs.ts'
import { settled } from './pull-request-schedule.ts'
import type { Backoff } from './pull-request-schedule.ts'

export type Repository = {
  readonly key: string
  readonly repository: GitHubRemote
  readonly lock: Semaphore.Semaphore
  canonical: GitHubRemote
  parent: string | undefined
  queued: boolean
  backoff: Backoff
  defaultBranch: string | undefined
}

export const makePullRequestRepositories = () => {
  const known = new Map<string, Repository>()

  const find = (repository: GitHubRemote) => known.get(repositoryKey(repository))

  const state = (repository: GitHubRemote) => {
    const found = find(repository)

    if (found) {
      return found
    }

    const created: Repository = {
      key: repositoryKey(repository),
      repository,
      lock: Semaphore.makeUnsafe(1),
      canonical: repository,
      parent: undefined,
      queued: false,
      backoff: settled,
      defaultBranch: undefined,
    }

    known.set(created.key, created)

    return created
  }

  const renamed = (queried: Repository, current: GitHubRemote) => {
    state(current).canonical = current

    queried.canonical = current
  }

  const canonical = (repository: GitHubRemote): GitHubRemote => {
    const next = find(repository)?.canonical ?? repository

    return repositoryKey(next) === repositoryKey(repository) ? next : canonical(next)
  }

  const holdOf = (
    repositories: ReadonlyArray<GitHubRemote | null | undefined>,
    now: number,
  ): PullRequestHold | null => {
    for (const repository of repositories) {
      const hold = repository ? find(repository)?.backoff.hold : undefined

      if (hold && (hold.until === null || hold.until > now)) {
        return hold
      }
    }

    return null
  }

  return { state, find, renamed, canonical, holdOf }
}

export type PullRequestRepositories = ReturnType<typeof makePullRequestRepositories>

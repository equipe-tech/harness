import type { GitHubRepository } from '@harness/contracts/github-repositories'

const minute = 60_000

const hour = 60 * minute

const day = 24 * hour

export const repositoryKey = ({ owner, name }: Pick<GitHubRepository, 'owner' | 'name'>) =>
  `${owner}/${name}`

export const visibleRepositories = (
  repositories: ReadonlyArray<GitHubRepository>,
  owner: string | null,
  search: string,
) => {
  const query = search.trim().toLowerCase()

  if (query === '' && owner === null) {
    return repositories
  }

  return repositories.filter(
    (repository) =>
      (owner === null || repository.owner === owner) &&
      (query === '' || repositoryKey(repository).toLowerCase().includes(query)),
  )
}

export const repositoryOwners = (
  repositories: ReadonlyArray<GitHubRepository>,
  login: string | undefined,
  organizations: ReadonlyArray<string> = [],
) => {
  const owners = new Set(login === undefined ? [] : [login])

  for (const { owner } of repositories) {
    owners.add(owner)
  }

  for (const organization of organizations) {
    owners.add(organization)
  }

  return [...owners]
}

export const pushedLabel = (pushedAt: number | null, now: number) => {
  if (pushedAt === null) {
    return ''
  }

  const elapsed = Math.max(0, now - pushedAt)

  if (elapsed < hour) {
    return `${Math.max(1, Math.floor(elapsed / minute))}m ago`
  }

  if (elapsed < day) {
    return `${Math.floor(elapsed / hour)}h ago`
  }

  if (elapsed < 7 * day) {
    return `${Math.floor(elapsed / day)}d ago`
  }

  const pushed = new Date(pushedAt)

  return pushed.getFullYear() === new Date(now).getFullYear()
    ? pushed.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    : pushed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}

export const progressDetail = (step: {
  readonly phase: string
  readonly percent: number
  readonly done: number
  readonly total: number
}) =>
  `${step.phase} ${step.percent}% (${step.done.toLocaleString('en-US')}/${step.total.toLocaleString('en-US')})`

export const sentence = (text: string) => (/[.!?]$/u.test(text) ? text : `${text}.`)

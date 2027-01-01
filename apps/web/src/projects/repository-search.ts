import { isGitHubRepositoryPath } from '@harness/contracts/github-repositories'
import type { GitHubRepository } from '@harness/contracts/github-repositories'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { gitHubUrlTarget, isGitHubUrl } from '../workspace/github-links.ts'
import type { CloneModel, CloneQueries } from './clone-state.ts'
import { invalidAccount, signedInLogin } from './project-github.ts'
import { repositoryKey, repositoryOwners, visibleRepositories } from './repository-list.ts'

type Filters = Pick<CloneModel, 'owner' | 'search'>

export type RepositoryQueries = Pick<
  CloneQueries,
  'github' | 'repositories' | 'matches' | 'organizations'
>

const gitHubPage = (input: string) => {
  const url = /^https?:\/\//u.test(input) ? input : `https://${input}`
  const path = /^https?:\/\/[a-z.]+\.[a-z]+\/([^?#\s\\]*)(?:[?#]\S*)?$/u.exec(url)?.[1]

  return path !== undefined && isGitHubUrl(url) ? { path, url } : undefined
}

const siteSection =
  /^(?:apps|collections|explore|features|login|marketplace|new|organizations|orgs|search|settings|sponsors|topics|users)$/u

const repositorySection =
  /^(?:actions|blame|blob|branch|branches|commit|commits|compare|discussions|issues|pulls|raw|releases|security|tags|tree|wiki)$/u

const supportedSection = (section: string | undefined, url: string) =>
  section === 'pull'
    ? gitHubUrlTarget(url)?._tag === 'Item'
    : section === undefined || repositorySection.test(section)

const emptyOrDotSegment = /^(?:\.|%2e){0,2}$/u

const repositoryPath = (input: string) => {
  const page = gitHubPage(input)

  if (page === undefined) {
    return input.replace(/^(?:ssh:\/\/git@github\.com\/|git@github\.com:)/u, '').replace(/\/$/u, '')
  }

  const parts = page.path.replace(/\/$/u, '').split('/')
  const [owner = '', , section] = parts

  if (
    siteSection.test(owner) ||
    !supportedSection(section, page.url) ||
    parts.some((part) => emptyOrDotSegment.test(part))
  ) {
    return undefined
  }

  return parts.slice(0, 2).join('/')
}

export const repositoryReference = (text: string) => {
  const path = repositoryPath(text.trim())?.replace(/\.git$/u, '')

  return path !== undefined && isGitHubRepositoryPath(path) ? path : undefined
}

export const searchText = (search: string) => {
  const input = search.trim().toLowerCase()

  return repositoryReference(input) ?? input
}

const searchFor = (text: string, owner: string | null) => {
  if (gitHubPage(text) !== undefined) {
    return undefined
  }

  if (isGitHubRepositoryPath(text)) {
    return owner === null || text.startsWith(`${owner.toLowerCase()}/`) ? text : undefined
  }

  return (text !== '' || owner !== null) && /^[a-z0-9._-]{0,100}$/u.test(text) ? text : undefined
}

export const couldMatchRepository = (key: string, change: Filters) => {
  const text = searchText(change.search)
  const search = searchFor(text, change.owner)

  if (search === undefined || (change.owner !== null && !key.startsWith(`${change.owner}/`))) {
    return false
  }

  return isGitHubRepositoryPath(text)
    ? key.toLowerCase() === text
    : key.toLowerCase().includes(text)
}

type Input = {
  readonly model: CloneModel
  readonly queries: Pick<CloneQueries, 'github'>
}

export const recentArgs = ({ model, queries }: Input) => {
  const login = signedInLogin(queries.github)

  return login === undefined || model.stage !== 'Choosing'
    ? []
    : Array.from({ length: model.recentPages }, (_, index) => ({
        login,
        page: index + 1,
        search: '',
      }))
}

export const matchArgs = ({ model, queries }: Input) => {
  const login = signedInLogin(queries.github)
  const search = searchFor(searchText(model.search), model.owner)

  return login === undefined || model.stage !== 'Choosing' || search === undefined
    ? []
    : Array.from({ length: model.matchPages }, (_, index) => {
        const request = { login, page: index + 1, search }

        return model.owner === null ? request : { ...request, owner: model.owner }
      })
}

type Entries = ReadonlyArray<CloneQueries['repositories'][number]>

const changedLogin = (
  entries: ReadonlyArray<{ readonly result: AsyncResult.AsyncResult<unknown, WorkspaceError> }>,
) => entries.some(({ result }) => invalidAccount(result))

const readPages = (entries: Entries) => {
  const rows: Array<GitHubRepository> = []
  let listedAt = 0
  let hasMore = false

  for (const { args, result } of entries) {
    if (result.waiting || !AsyncResult.isSuccess(result)) {
      const failure = !result.waiting && AsyncResult.isFailure(result)

      return {
        rows,
        listedAt,
        hasMore: false,
        pending: !failure,
        failure,
        failedPage: failure ? args : undefined,
      }
    }

    rows.push(...result.value.repositories)

    listedAt = Math.max(listedAt, result.value.listedAt)

    hasMore = result.value.hasMore === true
  }

  return {
    rows,
    listedAt,
    hasMore,
    pending: entries.length === 0,
    failure: false,
    failedPage: undefined,
  }
}

const distinctRows = (rows: ReadonlyArray<GitHubRepository>, text: string) => {
  const exact = isGitHubRepositoryPath(text)
  const seen = new Set<string>()

  return rows.filter((row) => {
    const key = repositoryKey(row).toLowerCase()

    if (seen.has(key) || (exact && key !== text)) {
      return false
    }

    seen.add(key)

    return true
  })
}

const ownerMenu = (queries: RepositoryQueries, rows: ReadonlyArray<GitHubRepository>) => {
  const login = signedInLogin(queries.github)
  const account = queries.organizations[0]
  const result = account?.args.login === login ? account?.result : undefined
  const loaded = result !== undefined && AsyncResult.isSuccess(result) && !result.waiting

  return {
    owners: repositoryOwners(rows, login, loaded ? result.value : []),
    loadingOwners: result !== undefined && (result.waiting || AsyncResult.isInitial(result)),
  }
}

export const repositoryResults = (model: Filters, queries: RepositoryQueries) => {
  const login = signedInLogin(queries.github)
  const text = searchText(model.search)
  const search = searchFor(text, model.owner)
  const recent = queries.repositories.filter(({ args }) => args.login === login)

  const matches = queries.matches.filter(
    ({ args }) =>
      args.login === login && args.search === search && args.owner === (model.owner ?? undefined),
  )

  if (changedLogin(recent) || changedLogin(matches) || changedLogin(queries.organizations)) {
    return {
      owners: [],
      loadingOwners: false,
      shown: [],
      listedAt: 0,
      hasMore: false,
      pending: false,
      failure: true,
      failedPage: undefined,
      searching: false,
    }
  }

  const local = readPages(recent)
  const page = search === undefined ? local : readPages(matches)
  const rows = search === undefined ? local.rows : [...local.rows, ...page.rows]

  return {
    ...ownerMenu(queries, local.rows),
    shown: distinctRows(visibleRepositories(rows, model.owner, text), text),
    listedAt: Math.max(local.listedAt, page.listedAt),
    hasMore: page.hasMore && (search !== undefined || text === ''),
    pending: page.pending,
    failure: page.failure,
    failedPage: page.failedPage,
    searching: search !== undefined,
  }
}

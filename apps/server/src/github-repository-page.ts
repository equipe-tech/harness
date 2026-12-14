import { isGitHubRepositoryPath } from '@harness/contracts/github-repositories'
import type { GitHubRepositoryQuery } from '@harness/contracts/github-repositories'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'

import type { gitHubApi } from './github-cli.ts'

type Api = Effect.Success<ReturnType<typeof gitHubApi>>

export const pageSize = 100

const batchSize = 30

const RepositoryItem = Schema.Struct({
  name: Schema.String,
  owner: Schema.Struct({ login: Schema.String }),
  private: Schema.Boolean,
  language: Schema.NullOr(Schema.String),
  pushed_at: Schema.NullOr(Schema.String),
})

const RepositoryPage = Schema.Array(RepositoryItem)

export type RepositoryRow = (typeof RepositoryPage.Type)[number]

const decodePage = Schema.decodeUnknownOption(Schema.fromJsonString(RepositoryPage))

const decodeRepository = Schema.decodeUnknownOption(Schema.fromJsonString(RepositoryItem))

const decodeSearch = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ items: RepositoryPage, total_count: Schema.Natural })),
)

export const pagesFrom = <A>(
  fetch: (index: number) => Effect.Effect<ReadonlyArray<A>, WorkspaceError>,
  last: number,
  index = 1,
): Effect.Effect<ReadonlyArray<A>, WorkspaceError> =>
  Effect.flatMap(fetch(index), (rows) =>
    rows.length < pageSize || index >= last
      ? Effect.succeed(rows)
      : Effect.map(pagesFrom(fetch, last, index + 1), (rest) => [...rows, ...rest]),
  )

const recent = (api: Api, index: number, size: number) =>
  api(
    'user/repos',
    [
      `per_page=${size}`,
      'sort=pushed',
      'affiliation=owner,collaborator,organization_member',
      `page=${index}`,
    ],
    decodePage,
  )

const searchPage = (api: Api, query: GitHubRepositoryQuery, visibility: 'private' | 'public') => {
  const size = batchSize / 2

  const terms = [
    query.search === '' ? '' : `${query.search} in:name`,
    query.owner === undefined ? '' : `user:${query.owner}`,
    `is:${visibility}`,
    'fork:true',
  ].filter(Boolean)

  return api(
    'search/repositories',
    [`q=${terms.join(' ')}`, `per_page=${size}`, `page=${query.page}`],
    decodeSearch,
  ).pipe(
    Effect.map((result) => ({
      rows: result.items,
      hasMore: query.page * size < Math.min(1000, result.total_count),
    })),
  )
}

export const repositoryPage = (api: Api, query: GitHubRepositoryQuery | undefined) =>
  Effect.gen(function* () {
    if (query === undefined) {
      const rows = yield* pagesFrom((index) => recent(api, index, pageSize), 5)

      return { rows, hasMore: false }
    }

    if (query.search === '' && query.owner === undefined) {
      const rows = yield* recent(api, query.page, batchSize)

      return { rows, hasMore: rows.length === batchSize }
    }

    const withinOwner = (owner: string) =>
      query.owner === undefined || owner.toLowerCase() === query.owner.toLowerCase()

    if (isGitHubRepositoryPath(query.search)) {
      if (!withinOwner(query.search.slice(0, query.search.indexOf('/')))) {
        return { rows: [], hasMore: false }
      }

      const item = yield* api(`repos/${query.search}`, [], decodeRepository)

      return { rows: withinOwner(item.owner.login) ? [item] : [], hasMore: false }
    }

    if (!/^[A-Za-z0-9._-]*$/u.test(query.search) || query.search.length > 100) {
      return yield* new WorkspaceError({ reason: 'InvalidInput' })
    }

    const [personal, general] = yield* Effect.all(
      [searchPage(api, query, 'private'), searchPage(api, query, 'public')],
      { concurrency: 2 },
    )

    return {
      rows: [...personal.rows, ...general.rows].filter((row) => withinOwner(row.owner.login)),
      hasMore: personal.hasMore || general.hasMore,
    }
  })

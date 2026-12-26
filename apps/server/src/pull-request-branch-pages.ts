import type { GitHubRemote } from '@harness/contracts/github-links'
import { Effect, Schema } from 'effect'

import type { GitHubFailure, GitHubTransport } from './github-graphql.ts'
import { decodedReply } from './github-graphql.ts'
import type { PullRequestRecord } from './pull-request-node.ts'
import type { AliasResult } from './pull-request-placement.ts'
import { newestCount, OpenHeadsPage, openHeadsQuery } from './pull-request-query.ts'

const pageLimit = 10

const decodePage = Schema.decodeUnknownOption(OpenHeadsPage)

export const ownedBy =
  (owner: string) =>
  ({ headRepositoryOwner }: Pick<PullRequestRecord, 'headRepositoryOwner'>) =>
    headRepositoryOwner?.login.toLowerCase() === owner.toLowerCase()

type Wanted = { readonly owner: string; readonly everyOpen: boolean }

export const branchPages = (transport: GitHubTransport) => {
  const pageAfter = ({ owner, name }: GitHubRemote, branch: string, after: string | undefined) =>
    decodedReply(
      transport.graphql(openHeadsQuery, {
        owner,
        name,
        branch,
        ...(after !== undefined && { after }),
      }),
      decodePage,
    ).pipe(Effect.map(({ repository }) => repository.pullRequests))

  const openNumbers = (repository: GitHubRemote, branch: string, { owner, everyOpen }: Wanted) =>
    Effect.gen(function* () {
      const numbers: Array<number> = []
      let after: string | undefined

      for (let read = 0; read < pageLimit; read += 1) {
        const { pageInfo, nodes } = yield* pageAfter(repository, branch, after)

        numbers.push(...nodes.filter(ownedBy(owner)).map(({ number }) => number))

        if (
          numbers.length > Number(everyOpen) ||
          !pageInfo.hasNextPage ||
          pageInfo.endCursor === null
        ) {
          return numbers
        }

        after = pageInfo.endCursor
      }

      return everyOpen ? undefined : numbers
    })

  return (
    repository: GitHubRemote,
    results: ReadonlyArray<AliasResult>,
    wanted: Wanted,
    read: (
      numbers: ReadonlyArray<number>,
    ) => Effect.Effect<ReadonlyArray<PullRequestRecord>, GitHubFailure>,
  ) =>
    Effect.gen(function* () {
      const owned = ownedBy(wanted.owner)

      const crowded = results.flatMap(({ alias, records }) =>
        alias.kind === 'branches' &&
        records?.length === newestCount &&
        (wanted.everyOpen || !records.some((record) => record.state === 'OPEN' && owned(record)))
          ? [alias.value]
          : [],
      )

      const hidden = yield* Effect.forEach(
        crowded,
        (branch) =>
          Effect.map(openNumbers(repository, branch, wanted), (numbers) => ({ branch, numbers })),
        { concurrency: 'unbounded' },
      )

      const numbers = hidden.flatMap((entry) => entry.numbers ?? [])

      const unproven = new Set(
        hidden.flatMap((entry) => (entry.numbers === undefined ? [entry.branch] : [])),
      )

      const found = numbers.length === 0 ? [] : yield* read(numbers)

      const completed = ({ alias, records }: AliasResult) => {
        if (alias.kind !== 'branches' || records === null) {
          return records
        }

        const added = found.filter(
          ({ number, headRefName }) =>
            headRefName === alias.value && !records.some((record) => record.number === number),
        )

        return unproven.has(alias.value) ? null : [...records, ...added]
      }

      return results.map((result) => ({ alias: result.alias, records: completed(result) }))
    })
}

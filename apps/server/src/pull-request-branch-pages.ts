import type { GitHubRemote } from '@harness/contracts/github-links'
import { Effect, Option, Schema } from 'effect'

import type { GitHubFailure, GitHubTransport } from './github-graphql.ts'
import type { PullRequestRecord } from './pull-request-node.ts'
import type { AliasResult } from './pull-request-placement.ts'
import { newestCount, OpenHeadsPage, openHeadsQuery } from './pull-request-query.ts'

const pageLimit = 10

const decodePage = Schema.decodeUnknownOption(OpenHeadsPage)

export const ownedBy =
  (owner: string) =>
  ({ headRepositoryOwner }: Pick<PullRequestRecord, 'headRepositoryOwner'>) =>
    headRepositoryOwner?.login.toLowerCase() === owner.toLowerCase()

export const branchPages = (transport: GitHubTransport) => {
  const pageAfter = ({ owner, name }: GitHubRemote, branch: string, after: string | undefined) =>
    Effect.gen(function* () {
      const cursor = after === undefined ? {} : { after }
      const reply = yield* transport.graphql(openHeadsQuery, { owner, name, branch, ...cursor })
      const page = decodePage(reply.data)

      return Option.isSome(page) ? page.value.repository.pullRequests : yield* reply.failure
    })

  const openNumbers = (repository: GitHubRemote, branch: string, owner: string) =>
    Effect.gen(function* () {
      let after: string | undefined

      for (let read = 0; read < pageLimit; read += 1) {
        const { pageInfo, nodes } = yield* pageAfter(repository, branch, after)
        const numbers = nodes.filter(ownedBy(owner)).map(({ number }) => number)

        if (numbers.length > 0 || !pageInfo.hasNextPage || pageInfo.endCursor === null) {
          return numbers
        }

        after = pageInfo.endCursor
      }

      return []
    })

  return (
    repository: GitHubRemote,
    results: ReadonlyArray<AliasResult>,
    owner: string,
    read: (
      numbers: ReadonlyArray<number>,
    ) => Effect.Effect<ReadonlyArray<PullRequestRecord>, GitHubFailure>,
  ) =>
    Effect.gen(function* () {
      const owned = ownedBy(owner)

      const crowded = results.flatMap(({ alias, records }) =>
        alias.kind === 'branches' &&
        records?.length === newestCount &&
        !records.some((record) => record.state === 'OPEN' && owned(record))
          ? [alias.value]
          : [],
      )

      const hidden = yield* Effect.forEach(
        crowded,
        (branch) => openNumbers(repository, branch, owner),
        { concurrency: 'unbounded' },
      )

      const numbers = hidden.flat()

      if (numbers.length === 0) {
        return results
      }

      const found = yield* read(numbers)

      return results.map(({ alias, records }) => ({
        alias,
        records:
          alias.kind === 'branches' && records !== null
            ? [...records, ...found.filter((record) => record.headRefName === alias.value)]
            : records,
      }))
    })
}

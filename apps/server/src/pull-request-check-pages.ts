import type { GitHubRemote } from '@harness/contracts/github-links'
import { Effect, Option, Schema } from 'effect'

import type { GitHubTransport } from './github-graphql.ts'
import type { PullRequestRecord } from './pull-request-node.ts'
import { CheckPage, checkPageQuery } from './pull-request-query.ts'

const pageLimit = 5

const decodePage = Schema.decodeUnknownOption(CheckPage)

export const checkPages = (transport: GitHubTransport) => {
  const pageAfter = ({ owner, name }: GitHubRemote, head: string, after: string) =>
    Effect.gen(function* () {
      const reply = yield* transport.graphql(checkPageQuery, { owner, name, head, after })
      const page = decodePage(reply.data)

      return Option.isSome(page)
        ? page.value.repository.object?.statusCheckRollup?.contexts
        : yield* reply.failure
    })

  return (repository: GitHubRemote, record: PullRequestRecord) =>
    Effect.gen(function* () {
      const first = record.commits.nodes[0]?.commit.statusCheckRollup?.contexts

      if (first === undefined) {
        return record
      }

      let { pageInfo, nodes } = first

      for (let read = 1; read < pageLimit && pageInfo.hasNextPage; read += 1) {
        const next =
          pageInfo.endCursor === null
            ? undefined
            : yield* pageAfter(repository, record.headRefOid, pageInfo.endCursor)

        if (next === undefined) {
          break
        }

        pageInfo = next.pageInfo

        nodes = [...nodes, ...next.nodes]
      }

      const contexts = { pageInfo, nodes }

      return {
        ...record,
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts } } }] },
      }
    })
}

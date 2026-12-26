import type { GitHubRemote } from '@harness/contracts/github-links'
import { Effect, Schema } from 'effect'

import type { GitHubTransport } from './github-graphql.ts'
import { decodedReply } from './github-graphql.ts'
import { contextsOf } from './pull-request-node.ts'
import type { PullRequestRecord } from './pull-request-node.ts'
import { CheckPage, checkPageQuery } from './pull-request-query.ts'

const pageLimit = 5

const decodePage = Schema.decodeUnknownOption(CheckPage)

export const checkPages = (transport: GitHubTransport) => {
  const pageAfter = ({ owner, name }: GitHubRemote, head: string, after: string) =>
    decodedReply(transport.graphql(checkPageQuery, { owner, name, head, after }), decodePage).pipe(
      Effect.map(({ repository }) => repository.object?.statusCheckRollup?.contexts),
    )

  return (repository: GitHubRemote, record: PullRequestRecord) =>
    Effect.gen(function* () {
      const commit = record.commits.nodes[0]?.commit
      const first = contextsOf(record)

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
        commits: { nodes: [{ commit: { ...commit, statusCheckRollup: { contexts } } }] },
      }
    })
}

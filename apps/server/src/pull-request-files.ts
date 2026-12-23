import type { PullRequestTarget } from '@harness/contracts/pull-request'
import type { DiffFile, DiffFiles } from '@harness/contracts/pull-request-detail'
import { Effect, Option, Schema } from 'effect'

import type { GitHubTransport } from './github-graphql.ts'

const pageSize = 100
const pageLimit = 3

const viewedQuery = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  rateLimit { resetAt }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      baseRefName headRefOid changedFiles
      files(first: ${pageSize}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { path viewerViewedState }
      }
    }
  }
}`

const decodeViewed = Schema.decodeUnknownOption(
  Schema.Struct({
    repository: Schema.Struct({
      pullRequest: Schema.Struct({
        baseRefName: Schema.String,
        headRefOid: Schema.String,
        changedFiles: Schema.Natural,
        files: Schema.NullOr(
          Schema.Struct({
            pageInfo: Schema.Struct({
              hasNextPage: Schema.Boolean,
              endCursor: Schema.NullOr(Schema.String),
            }),
            nodes: Schema.Array(
              Schema.Struct({ path: Schema.String, viewerViewedState: Schema.String }),
            ),
          }),
        ),
      }),
    }),
  }),
)

const FileNode = Schema.Struct({
  filename: Schema.NonEmptyString,
  previous_filename: Schema.optionalKey(Schema.NonEmptyString),
  status: Schema.String,
  additions: Schema.Natural,
  deletions: Schema.Natural,
  patch: Schema.optionalKey(Schema.String),
})

const decodeFiles = Schema.decodeUnknownOption(Schema.Array(FileNode))

const stateOf = (status: string): DiffFile['state'] => {
  switch (status) {
    case 'added':
    case 'copied':
      return 'Added'
    case 'removed':
      return 'Deleted'
    case 'renamed':
      return 'Renamed'
    default:
      return 'Modified'
  }
}

const fileOf = (node: typeof FileNode.Type, viewed: ReadonlySet<string>): DiffFile => ({
  path: node.filename,
  ...(node.previous_filename !== undefined && { previousPath: node.previous_filename }),
  state: stateOf(node.status),
  additions: node.additions,
  deletions: node.deletions,
  patch: node.patch ?? null,
  viewed: viewed.has(node.filename),
})

export const pullRequestFiles = (transport: GitHubTransport) => {
  const viewedPage = ({ owner, name, number }: PullRequestTarget, after: string | null) =>
    Effect.gen(function* () {
      const reply = yield* transport.graphql(viewedQuery, {
        owner,
        name,
        number,
        ...(after !== null && { after }),
      })

      const page = decodeViewed(reply.data)

      return Option.isSome(page) ? page.value.repository.pullRequest : yield* reply.failure
    })

  const filePage = ({ owner, name, number }: PullRequestTarget, page: number) =>
    Effect.gen(function* () {
      const reply = yield* transport.rest(
        'GET',
        `repos/${owner}/${name}/pulls/${number}/files?per_page=${pageSize}&page=${page}`,
      )

      const files = decodeFiles(reply.body)

      return Option.isSome(files) ? files.value : yield* reply.failure
    })

  return (target: PullRequestTarget) =>
    Effect.gen(function* () {
      const first = yield* viewedPage(target, null)
      const pages = Math.min(pageLimit, Math.ceil(first.changedFiles / pageSize))
      const viewed = new Set<string>()
      let { files } = first

      for (let page = 1; files !== null; page += 1) {
        for (const { path, viewerViewedState } of files.nodes) {
          if (viewerViewedState === 'VIEWED') {
            viewed.add(path)
          }
        }

        const { hasNextPage, endCursor } = files.pageInfo

        files =
          page < pages && hasNextPage && endCursor !== null
            ? (yield* viewedPage(target, endCursor)).files
            : null
      }

      const read = yield* Effect.forEach(
        Array.from({ length: pages }, (_, index) => index + 1),
        (page) => filePage(target, page),
        { concurrency: 'unbounded' },
      )

      return {
        base: first.baseRefName,
        head: first.headRefOid,
        files: read.flat().map((node) => fileOf(node, viewed)),
        total: first.changedFiles,
      } satisfies DiffFiles
    })
}

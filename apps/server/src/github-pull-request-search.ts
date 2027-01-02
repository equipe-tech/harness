import type { GitHubRemote } from '@harness/contracts/github-links'
import type { PullRequestMatch } from '@harness/contracts/pull-request-search'
import { Effect, Option, Schema } from 'effect'

import type { GitHubReply, GitHubTransport } from './github-graphql.ts'
import { pullRequestMatch } from './pull-request-match.ts'
import { layerState } from './pull-request-node.ts'

export type FoundPullRequests = {
  readonly repository: GitHubRemote
  readonly pullRequests: ReadonlyArray<PullRequestMatch>
}

const resultLimit = 99
const largestNumber = 2_147_483_647

const Owner = Schema.Struct({ login: Schema.String })

const SearchedNode = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  title: Schema.String,
  state: Schema.Literals(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: Schema.Boolean,
  headRefName: Schema.NonEmptyString,
  baseRefName: Schema.NonEmptyString,
  updatedAt: Schema.String,
  author: Schema.NullOr(Owner),
})

const Nodes = Schema.Struct({ nodes: Schema.NullOr(Schema.Array(Schema.Unknown)) })

const decodeNode = Schema.decodeUnknownOption(SearchedNode)

const decodeAnswer = Schema.decodeUnknownOption(
  Schema.Struct({
    repository: Schema.Struct({
      name: Schema.String,
      owner: Owner,
      pullRequest: Schema.optionalKey(Schema.Unknown),
      pullRequests: Schema.optionalKey(Nodes),
    }),
    search: Schema.optionalKey(Nodes),
  }),
)

const fields = 'number title state isDraft headRefName baseRefName updatedAt author { login }'

const header = 'viewer { login } rateLimit { limit remaining resetAt }'

const recentDocument = `query($owner: String!, $name: String!) {
  ${header}
  repository(owner: $owner, name: $name) {
    owner { login } name
    pullRequests(first: ${resultLimit}, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ${fields} } }
  }
}`

const numberDocument = `query($owner: String!, $name: String!, $number: Int!) {
  ${header}
  repository(owner: $owner, name: $name) {
    owner { login } name
    pullRequest(number: $number) { ${fields} }
  }
}`

const textDocument = `query($owner: String!, $name: String!, $search: String!) {
  ${header}
  repository(owner: $owner, name: $name) { owner { login } name }
  search(type: ISSUE, query: $search, first: ${resultLimit}) { nodes { ... on PullRequest { ${fields} } } }
}`

const isNumber = (query: string) => /^\d+$/u.test(query)

const requestFor = ({ owner, name }: GitHubRemote, query: string) => {
  if (query === '') {
    return { document: recentDocument, variables: { owner, name } }
  }

  if (isNumber(query)) {
    return { document: numberDocument, variables: { owner, name, number: Number(query) } }
  }

  const search = `is:pr "${query}" sort:updated-desc repo:${owner}/${name}`

  return { document: textDocument, variables: { owner, name, search } }
}

const matchOf = (repository: GitHubRemote, node: unknown): ReadonlyArray<PullRequestMatch> =>
  Option.match(decodeNode(node), {
    onNone: () => [],
    onSome: (found) => [
      pullRequestMatch({
        ...repository,
        number: found.number,
        title: found.title,
        branch: found.headRefName,
        base: found.baseRefName,
        state: layerState(found),
        author: found.author?.login ?? null,
        updatedAt: Date.parse(found.updatedAt) || 0,
      }),
    ],
  })

const answerOf = ({ data, errors }: GitHubReply) =>
  decodeAnswer(data).pipe(
    Option.filter(() => errors.every(({ type }) => type === 'NOT_FOUND')),
    Option.map(({ repository: found, search }): FoundPullRequests => {
      const repository = { owner: found.owner.login, name: found.name }
      const listed = found.pullRequests?.nodes ?? search?.nodes ?? [found.pullRequest]

      return { repository, pullRequests: listed.flatMap((node) => matchOf(repository, node)) }
    }),
  )

export const pullRequestSearch =
  (transport: GitHubTransport) => (repository: GitHubRemote, query: string) => {
    if (isNumber(query) && Number(query) > largestNumber) {
      return Effect.succeed<FoundPullRequests>({ repository, pullRequests: [] })
    }

    const { document, variables } = requestFor(repository, query)

    return transport.graphql(document, variables).pipe(
      Effect.flatMap((reply) =>
        Option.match(answerOf(reply), {
          onNone: () => Effect.fail(reply.failure),
          onSome: Effect.succeed,
        }),
      ),
    )
  }

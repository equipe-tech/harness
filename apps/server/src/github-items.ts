import type { GitHubItemStatus, GitHubItemTarget } from '@harness/contracts/github-links'
import { Clock, Effect, Option, Schema } from 'effect'

import { gitHubActor } from './github-actor.ts'
import type { GitHubInput, GitHubTransport } from './github-graphql.ts'
import { layerState, reviewState, statusState } from './pull-request-node.ts'
import { unavailable } from './workspace-unavailable.ts'

const Author = Schema.NullOr(Schema.Struct({ login: Schema.String, avatarUrl: Schema.String }))

const Item = Schema.Union([
  Schema.Struct({
    __typename: Schema.Literal('Issue'),
    number: Schema.Int,
    title: Schema.String,
    createdAt: Schema.String,
    author: Author,
    issueState: Schema.String,
    stateReason: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    __typename: Schema.Literal('PullRequest'),
    number: Schema.Int,
    title: Schema.String,
    createdAt: Schema.String,
    author: Author,
    pullState: Schema.Literals(['OPEN', 'CLOSED', 'MERGED']),
    isDraft: Schema.Boolean,
    mergeable: Schema.String,
    reviewDecision: Schema.NullOr(Schema.String),
    isInMergeQueue: Schema.Boolean,
    additions: Schema.Natural,
    deletions: Schema.Natural,
    changedFiles: Schema.Natural,
    commits: Schema.Struct({
      nodes: Schema.Array(
        Schema.Struct({
          commit: Schema.Struct({
            statusCheckRollup: Schema.NullOr(Schema.Struct({ state: Schema.String })),
          }),
        }),
      ),
    }),
  }),
])

type Item = typeof Item.Type

type PullRequest = Extract<Item, { __typename: 'PullRequest' }>

type Pull = NonNullable<GitHubItemStatus['pull']>

const decodeItem = Schema.decodeUnknownOption(Item)

const decodeRepository = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))

const fields = `
fragment issue on Issue {
  number title createdAt author { login avatarUrl(size: 40) } issueState: state stateReason
}
fragment pull on PullRequest {
  number title createdAt author { login avatarUrl(size: 40) } pullState: state
  isDraft mergeable reviewDecision isInMergeQueue additions deletions changedFiles
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
}`

const itemsQuery = (items: ReadonlyArray<GitHubItemTarget>) => {
  const parameters = items.map(
    (_, index) => `$o${index}: String!, $r${index}: String!, $n${index}: Int!`,
  )

  const selections = items.map(
    (_, index) => `  i${index}: repository(owner: $o${index}, name: $r${index}) {
    item: issueOrPullRequest(number: $n${index}) { __typename ...issue ...pull }
  }`,
  )

  return `query(${parameters.join(', ')}) {
  viewer { login } rateLimit { limit remaining resetAt }
${selections.join('\n')}
}${fields}`
}

const checksOf = ({ commits }: PullRequest): Pull['checks'] => {
  const state = commits.nodes[0]?.commit.statusCheckRollup?.state

  return state === undefined ? 'None' : statusState(state)
}

export const closedIssueState = (reason: string | null | undefined) =>
  reason === 'NOT_PLANNED' || reason === 'DUPLICATE' ? 'NotPlanned' : 'Completed'

const itemState = (item: Item): GitHubItemStatus['item'] => {
  const { number } = item

  if (item.__typename === 'PullRequest') {
    return {
      _tag: 'PullRequest',
      number,
      state: layerState({ state: item.pullState, isDraft: item.isDraft }),
    }
  }

  if (item.issueState === 'OPEN') {
    return { _tag: 'Issue', number, state: 'Open' }
  }

  return {
    _tag: 'Issue',
    number,
    state: closedIssueState(item.stateReason),
  }
}

const statusOf = (item: Item, checkedAt: number): GitHubItemStatus | null => {
  const openedAt = Date.parse(item.createdAt)

  return Number.isNaN(openedAt)
    ? null
    : {
        item: itemState(item),
        title: item.title,
        author: item.author && gitHubActor(item.author.login, item.author.avatarUrl),
        openedAt,
        pull:
          item.__typename === 'Issue'
            ? null
            : {
                checks: checksOf(item),
                review: reviewState(item.reviewDecision),
                conflict: item.mergeable === 'CONFLICTING',
                queued: item.isInMergeQueue,
                additions: item.additions,
                deletions: item.deletions,
                changedFiles: item.changedFiles,
              },
        checkedAt,
      }
}

export const gitHubItems =
  ({ graphql }: Pick<GitHubTransport, 'graphql'>) =>
  (items: ReadonlyArray<GitHubItemTarget>) =>
    Effect.gen(function* () {
      if (items.length === 0) {
        return []
      }

      const variables: GitHubInput = Object.fromEntries<string | number>(
        items.flatMap(
          ({ owner, name, number }, index): ReadonlyArray<readonly [string, string | number]> => [
            [`o${index}`, owner],
            [`r${index}`, name],
            [`n${index}`, number],
          ],
        ),
      )

      const reply = yield* graphql(itemsQuery(items), variables).pipe(Effect.mapError(unavailable))
      const found = decodeRepository(reply.data)

      if (Option.isNone(found)) {
        return yield* Effect.fail(unavailable())
      }

      const checkedAt = yield* Clock.currentTimeMillis

      return items.map((_, index) =>
        decodeRepository(found.value[`i${index}`]).pipe(
          Option.flatMap(({ item }) => decodeItem(item)),
          Option.map((item) => statusOf(item, checkedAt)),
          Option.getOrNull,
        ),
      )
    })

import { CommitId, PullRequestError } from '@harness/contracts/pull-request'
import type { PullRequest, PullRequestTarget } from '@harness/contracts/pull-request'
import type { PullRequestActivity, PullRequestDetail } from '@harness/contracts/pull-request-detail'
import { Effect, Schema } from 'effect'

import { repositoryKey } from './checkout-refs.ts'
import { gitHubActor } from './github-actor.ts'
import type { GitHubTransport } from './github-graphql.ts'
import { decodedReply } from './github-graphql.ts'
import type { PullRequestReader } from './pull-request-lookup.ts'

const actorFields = 'login avatarUrl(size: 40)'

const commentFields = `id author { ${actorFields} } body createdAt`

const detailQuery = `query($owner: String!, $name: String!, $number: Int!, $head: String!) {
  viewer { login } rateLimit { limit remaining resetAt }
  repository(owner: $owner, name: $name) {
    autoMergeAllowed
    pullRequest(number: $number) {
      author { ${actorFields} } createdAt body mergedAt mergedBy { ${actorFields} }
      autoMergeRequest { mergeMethod } viewerCanEnableAutoMerge viewerCanReopen
      headRef { id }
      baseRef { compare(headRef: $head) { behindBy } }
      latestOpinionatedReviews(first: 50) { nodes { author { ${actorFields} } state commit { oid } } }
      reviewRequests(first: 50) { nodes { requestedReviewer {
        ... on User { ${actorFields} } ... on Bot { ${actorFields} }
        ... on Mannequin { ${actorFields} } ... on Team { slug teamAvatarUrl: avatarUrl(size: 40) }
      } } }
      suggestedReviewers { reviewer { login } }
      comments(last: 50) { totalCount nodes { ${commentFields} } }
      reviews(last: 50) { totalCount nodes { id author { ${actorFields} } body state submittedAt } }
      reviewThreads(last: 100) { totalCount nodes {
        id path line originalLine isResolved isOutdated
        comments(first: 20) { totalCount nodes { ${commentFields} } }
      } }
      commits(last: 50) { totalCount nodes { commit {
        oid messageHeadline committedDate author { name user { ${actorFields} } }
      } } }
      timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) {
        nodes { ... on ClosedEvent { actor { ${actorFields} } createdAt } }
      }
    }
  }
}`

const Actor = Schema.NullOr(
  Schema.Struct({ login: Schema.String, avatarUrl: Schema.optionalKey(Schema.String) }),
)

const nodes = <S extends Schema.Top>(node: S) => Schema.Struct({ nodes: Schema.Array(node) })

const counted = <S extends Schema.Top>(node: S) =>
  Schema.Struct({ totalCount: Schema.Natural, nodes: Schema.Array(node) })

const CommentNode = Schema.Struct({
  id: Schema.String,
  author: Actor,
  body: Schema.String,
  createdAt: Schema.String,
})

const DetailNode = Schema.Struct({
  author: Actor,
  createdAt: Schema.String,
  body: Schema.String,
  mergedAt: Schema.NullOr(Schema.String),
  mergedBy: Actor,
  autoMergeRequest: Schema.NullOr(Schema.Struct({ mergeMethod: Schema.String })),
  viewerCanEnableAutoMerge: Schema.Boolean,
  viewerCanReopen: Schema.Boolean,
  headRef: Schema.NullOr(Schema.Struct({ id: Schema.String })),
  baseRef: Schema.NullOr(
    Schema.Struct({ compare: Schema.NullOr(Schema.Struct({ behindBy: Schema.Natural })) }),
  ),
  latestOpinionatedReviews: Schema.NullOr(
    nodes(
      Schema.Struct({
        author: Actor,
        state: Schema.String,
        commit: Schema.NullOr(Schema.Struct({ oid: CommitId })),
      }),
    ),
  ),
  reviewRequests: Schema.NullOr(
    nodes(
      Schema.Struct({
        requestedReviewer: Schema.NullOr(
          Schema.Struct({
            login: Schema.optionalKey(Schema.String),
            avatarUrl: Schema.optionalKey(Schema.String),
            slug: Schema.optionalKey(Schema.String),
            teamAvatarUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
          }),
        ),
      }),
    ),
  ),
  suggestedReviewers: Schema.Array(
    Schema.NullOr(Schema.Struct({ reviewer: Schema.Struct({ login: Schema.String }) })),
  ),
  comments: counted(CommentNode),
  reviews: counted(
    Schema.Struct({
      id: Schema.String,
      author: Actor,
      body: Schema.String,
      state: Schema.String,
      submittedAt: Schema.NullOr(Schema.String),
    }),
  ),
  reviewThreads: counted(
    Schema.Struct({
      id: Schema.String,
      path: Schema.String,
      line: Schema.NullOr(Schema.Int),
      originalLine: Schema.NullOr(Schema.Int),
      isResolved: Schema.Boolean,
      isOutdated: Schema.Boolean,
      comments: counted(CommentNode),
    }),
  ),
  commits: counted(
    Schema.Struct({
      commit: Schema.Struct({
        oid: Schema.String,
        messageHeadline: Schema.String,
        committedDate: Schema.String,
        author: Schema.NullOr(Schema.Struct({ name: Schema.NullOr(Schema.String), user: Actor })),
      }),
    }),
  ),
  timelineItems: nodes(Schema.Struct({ actor: Actor, createdAt: Schema.String })),
})

type DetailNode = typeof DetailNode.Type

const decodeDetail = Schema.decodeUnknownOption(
  Schema.Struct({
    repository: Schema.Struct({
      autoMergeAllowed: Schema.Boolean,
      pullRequest: DetailNode,
    }),
  }),
)

const methods = { MERGE: 'Merge', SQUASH: 'Squash', REBASE: 'Rebase' } as const

const methodOf = (raw: string) =>
  raw === 'SQUASH' || raw === 'REBASE' ? methods[raw] : methods.MERGE

const commentOf = ({ id, author, body, createdAt }: typeof CommentNode.Type) => ({
  id,
  author: author?.login ?? null,
  body,
  at: Date.parse(createdAt),
})

const reviewStates = {
  APPROVED: 'Approved',
  CHANGES_REQUESTED: 'ChangesRequested',
} as const

const opinion = (state: string) =>
  state === 'APPROVED' || state === 'CHANGES_REQUESTED' ? reviewStates[state] : undefined

const reviewsOf = ({ reviews }: DetailNode): ReadonlyArray<PullRequestActivity> =>
  reviews.nodes.flatMap(({ id, author, body, state, submittedAt }) => {
    const decided = opinion(state)

    return submittedAt === null || (decided === undefined && body.trim() === '')
      ? []
      : [
          {
            _tag: 'Review' as const,
            id,
            author: author?.login ?? null,
            body,
            state: decided ?? ('Commented' as const),
            at: Date.parse(submittedAt),
          },
        ]
  })

const lineOf = (line: number | null) => (line !== null && line > 0 ? line : null)

const conversationsOf = ({ reviewThreads }: DetailNode): ReadonlyArray<PullRequestActivity> =>
  reviewThreads.nodes.flatMap((thread) => {
    const [first, ...replies] = thread.comments.nodes.map(commentOf)

    return first === undefined
      ? []
      : [
          {
            _tag: 'Conversation' as const,
            id: thread.id,
            path: thread.path,
            line: lineOf(thread.line ?? thread.originalLine),
            resolved: thread.isResolved,
            outdated: thread.isOutdated,
            comments: [first, ...replies] as const,
            omitted: Math.max(0, thread.comments.totalCount - thread.comments.nodes.length),
            at: first.at,
          },
        ]
  })

const activityOf = (node: DetailNode) => {
  const activity: ReadonlyArray<PullRequestActivity> = [
    ...node.commits.nodes.map(({ commit }) => ({
      _tag: 'Commit' as const,
      id: commit.oid,
      author: commit.author?.user?.login ?? commit.author?.name ?? null,
      headline: commit.messageHeadline,
      at: Date.parse(commit.committedDate),
    })),
    ...node.comments.nodes.map((comment) => ({ _tag: 'Comment' as const, ...commentOf(comment) })),
    ...reviewsOf(node),
    ...conversationsOf(node),
  ]

  return activity.toSorted((left, right) => right.at - left.at)
}

type Reviewer = PullRequestDetail['reviewers'][number]

const decidedReviewers = (node: DetailNode): ReadonlyArray<Reviewer> =>
  (node.latestOpinionatedReviews?.nodes ?? []).flatMap(({ author, state, commit }) => {
    const decided = opinion(state)

    return author === null || decided === undefined
      ? []
      : [{ name: author.login, state: decided, ...(commit && { commit: commit.oid }) }]
  })

const requestedReviewers = (node: DetailNode): ReadonlyArray<Reviewer> =>
  (node.reviewRequests?.nodes ?? []).flatMap(({ requestedReviewer }) => {
    const { login, slug, teamAvatarUrl } = requestedReviewer ?? {}

    if (login !== undefined) {
      return [{ name: login, state: 'Requested' }]
    }

    return slug === undefined
      ? []
      : [
          {
            name: slug,
            state: 'Requested',
            teamAvatar: teamAvatarUrl ? gitHubActor(slug, teamAvatarUrl).avatarUrl : null,
          },
        ]
  })

const reviewersOf = (node: DetailNode) => [
  ...new Map(
    [...decidedReviewers(node), ...requestedReviewers(node)].map((found) => [found.name, found]),
  ).values(),
]

const actorsOf = (node: DetailNode): ReadonlyArray<typeof Actor.Type | undefined> => [
  node.author,
  node.mergedBy,
  ...(node.latestOpinionatedReviews?.nodes ?? []).map(({ author }) => author),
  ...node.comments.nodes.map(({ author }) => author),
  ...node.reviews.nodes.map(({ author }) => author),
  ...node.reviewThreads.nodes.flatMap((thread) =>
    thread.comments.nodes.map(({ author }) => author),
  ),
  ...node.commits.nodes.map(({ commit }) => commit.author?.user),
  ...node.timelineItems.nodes.map(({ actor }) => actor),
]

const avatarsOf = (node: DetailNode) => {
  const requested = (node.reviewRequests?.nodes ?? []).map(({ requestedReviewer }) => ({
    login: requestedReviewer?.login,
    avatarUrl: requestedReviewer?.avatarUrl,
  }))

  return Object.fromEntries(
    [...actorsOf(node), ...requested].flatMap((actor) => {
      const { login, avatarUrl } = actor ?? {}

      const url =
        login === undefined || avatarUrl === undefined
          ? null
          : gitHubActor(login, avatarUrl).avatarUrl

      return login === undefined || url === null ? [] : [[login, url]]
    }),
  )
}

const endOf = (node: DetailNode, { state }: PullRequest): PullRequestDetail['ended'] => {
  if (state === 'Merged' && node.mergedAt !== null) {
    return { by: node.mergedBy?.login ?? null, at: Date.parse(node.mergedAt) }
  }

  const closed = node.timelineItems.nodes[0]

  return state === 'Closed' && closed !== undefined
    ? { by: closed.actor?.login ?? null, at: Date.parse(closed.createdAt) }
    : null
}

const deletable = (node: DetailNode, pullRequest: PullRequest, defaultBranch: string) =>
  node.headRef !== null &&
  pullRequest.state === 'Merged' &&
  pullRequest.canMerge &&
  pullRequest.branch !== defaultBranch &&
  pullRequest.headRepository !== null &&
  repositoryKey(pullRequest.headRepository) === repositoryKey(pullRequest)

export const pullRequestDetails =
  (transport: Pick<GitHubTransport, 'graphql'>, reader: Pick<PullRequestReader, 'observe'>) =>
  (target: PullRequestTarget) =>
    Effect.gen(function* () {
      const { owner, name, number } = target
      const observed = yield* reader.observe({ owner, name }, { branches: [], numbers: [number] })
      const pullRequest = observed.pullRequests.get(number)

      if (pullRequest === undefined) {
        return yield* new PullRequestError({
          reason: 'Refused',
          detail: 'GitHub did not return this pull request.',
        })
      }

      const { repository } = yield* decodedReply(
        transport.graphql(detailQuery, { owner, name, number, head: pullRequest.head }),
        decodeDetail,
      )

      const { autoMergeAllowed, pullRequest: node } = repository
      const { comments, reviews, reviewThreads, commits } = node

      return {
        pullRequest,
        author: node.author?.login ?? null,
        createdAt: Date.parse(node.createdAt),
        body: node.body,
        ended: endOf(node, pullRequest),
        behindBy: node.baseRef?.compare?.behindBy ?? null,
        reviewers: reviewersOf(node),
        suggested: node.suggestedReviewers.flatMap((entry) => entry?.reviewer.login ?? []),
        comments: comments.totalCount + reviewThreads.totalCount,
        openConversations: reviewThreads.nodes.filter(({ isResolved }) => !isResolved).length,
        activity: activityOf(node),
        omitted: [comments, reviews, reviewThreads, commits].some(
          (page) => page.totalCount > page.nodes.length,
        ),
        autoMerge: node.autoMergeRequest && { method: methodOf(node.autoMergeRequest.mergeMethod) },
        canAutoMerge: autoMergeAllowed && node.viewerCanEnableAutoMerge,
        canReopen: node.viewerCanReopen,
        canDeleteBranch: deletable(node, pullRequest, observed.defaultBranch),
        avatars: avatarsOf(node),
      } satisfies PullRequestDetail
    })

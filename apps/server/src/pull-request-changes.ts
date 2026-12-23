import type { PullRequestError, PullRequestTarget } from '@harness/contracts/pull-request'
import { PullRequestChange } from '@harness/contracts/pull-request-detail'
import { Effect, Option, Schema } from 'effect'

import type { GitHubFailure, GitHubInput, GitHubReply, GitHubTransport } from './github-graphql.ts'
import { changed, refused, unconfirmed } from './pull-request-merge.ts'

const subjectQuery = `query($owner: String!, $name: String!, $number: Int!) {
  rateLimit { resetAt }
  repository(owner: $owner, name: $name) {
    id defaultBranchRef { name }
    pullRequest(number: $number) { id state headRefOid headRefName isCrossRepository }
  }
}`

const conversationQuery = `query($id: ID!) {
  rateLimit { resetAt }
  node(id: $id) { ... on PullRequestReviewThread { pullRequest { id } } }
}`

const decodeSubject = Schema.decodeUnknownOption(
  Schema.Struct({
    repository: Schema.Struct({
      id: Schema.String,
      defaultBranchRef: Schema.NullOr(Schema.Struct({ name: Schema.String })),
      pullRequest: Schema.Struct({
        id: Schema.String,
        state: Schema.String,
        headRefOid: Schema.String,
        headRefName: Schema.String,
        isCrossRepository: Schema.Boolean,
      }),
    }),
  }),
)

const decodeConversation = Schema.decodeUnknownOption(
  Schema.Struct({
    node: Schema.Struct({ pullRequest: Schema.Struct({ id: Schema.String }) }),
  }),
)

const decodeMutation = Schema.decodeUnknownOption(
  Schema.Struct({ result: Schema.Struct({ clientMutationId: Schema.NullOr(Schema.String) }) }),
)

const decodeCreated = Schema.decodeUnknownOption(
  Schema.Struct({ url: Schema.String, message: Schema.optionalKey(Schema.Never) }),
)

const mutationOf = (name: string) => {
  const input = `${name[0]?.toUpperCase()}${name.slice(1)}Input`

  return `mutation($input: ${input}!) { result: ${name}(input: $input) { clientMutationId } }`
}

const missingRef = '0'.repeat(40)

const settle = (failure: GitHubFailure): Effect.Effect<never, PullRequestError | GitHubFailure> => {
  switch (failure.hold.reason) {
    case 'Refused':
      return Effect.fail(refused(failure.detail))
    case 'Offline':
      return Effect.fail(unconfirmed())
    default:
      return Effect.fail(failure)
  }
}

const submit = (
  request: Effect.Effect<GitHubReply, GitHubFailure>,
  acknowledged: (reply: GitHubReply) => boolean,
) =>
  request.pipe(
    Effect.flatMap((reply) => (acknowledged(reply) ? Effect.void : Effect.fail(reply.failure))),
    Effect.catchTag('GitHubFailure', settle),
  )

export const pullRequestChanges = (transport: GitHubTransport) => {
  const mutate = (name: string, input: GitHubInput) =>
    submit(transport.graphql(mutationOf(name), { input }), ({ data }) =>
      Option.isSome(decodeMutation(data)),
    )

  const post = ({ owner, name, number }: PullRequestTarget, path: string, body: GitHubInput) =>
    submit(
      transport.rest('POST', `repos/${owner}/${name}/pulls/${number}/${path}`, body),
      ({ body: created }) => Option.isSome(decodeCreated(created)),
    )

  const subjectOf = ({ owner, name, number }: PullRequestTarget) =>
    Effect.gen(function* () {
      const reply = yield* transport.graphql(subjectQuery, { owner, name, number })
      const subject = decodeSubject(reply.data)

      return Option.isSome(subject) ? subject.value.repository : yield* reply.failure
    })

  const ownConversation = (id: string, pullRequestId: string) =>
    Effect.gen(function* () {
      const reply = yield* transport.graphql(conversationQuery, { id })
      const found = Option.getOrUndefined(decodeConversation(reply.data))

      if (found === undefined) {
        return yield* reply.failure
      }

      if (found.node.pullRequest.id !== pullRequestId) {
        return yield* refused('That conversation belongs to another pull request.')
      }
    })

  const apply = (target: PullRequestTarget, change: PullRequestChange) =>
    Effect.gen(function* () {
      const { id: repositoryId, defaultBranchRef, pullRequest } = yield* subjectOf(target)
      const { id: pullRequestId, headRefName, headRefOid } = pullRequest

      return yield* PullRequestChange.match(change, {
        Comment: ({ body }) => mutate('addComment', { subjectId: pullRequestId, body }),
        Reply: ({ conversation, body }) =>
          ownConversation(conversation, pullRequestId).pipe(
            Effect.andThen(
              mutate('addPullRequestReviewThreadReply', {
                pullRequestReviewThreadId: conversation,
                body,
              }),
            ),
          ),
        Resolve: ({ conversation, resolved }) =>
          ownConversation(conversation, pullRequestId).pipe(
            Effect.andThen(
              mutate(resolved ? 'resolveReviewThread' : 'unresolveReviewThread', {
                threadId: conversation,
              }),
            ),
          ),
        LineComment: ({ path, from, to, side, head, body }) => {
          const placed = side === 'Before' ? 'LEFT' : 'RIGHT'

          return head === headRefOid
            ? post(target, 'comments', {
                body,
                path,
                commit_id: head,
                line: Math.max(from, to),
                side: placed,
                ...(from !== to && { start_line: Math.min(from, to), start_side: placed }),
              })
            : Effect.fail(changed())
        },
        RequestReview: ({ login }) => post(target, 'requested_reviewers', { reviewers: [login] }),
        AutoMerge: ({ method, head }) => {
          if (method === null) {
            return mutate('disablePullRequestAutoMerge', { pullRequestId })
          }

          return head === headRefOid
            ? mutate('enablePullRequestAutoMerge', {
                pullRequestId,
                mergeMethod: method.toUpperCase(),
                expectedHeadOid: head,
              })
            : Effect.fail(changed())
        },
        Reopen: () => mutate('reopenPullRequest', { pullRequestId }),
        DeleteBranch: ({ head }) => {
          if (head !== headRefOid) {
            return Effect.fail(changed())
          }

          return pullRequest.state !== 'MERGED' ||
            pullRequest.isCrossRepository ||
            headRefName === defaultBranchRef?.name
            ? Effect.fail(refused('Only the merged branch of this repository can be deleted.'))
            : mutate('updateRefs', {
                repositoryId,
                refUpdates: [
                  { name: `refs/heads/${headRefName}`, beforeOid: head, afterOid: missingRef },
                ],
              })
        },
        View: ({ path, viewed }) =>
          mutate(viewed ? 'markFileAsViewed' : 'unmarkFileAsViewed', { pullRequestId, path }),
      })
    })

  return (target: PullRequestTarget, change: PullRequestChange) =>
    Effect.flatMap(transport.signIn, (pinned) => pinned(apply(target, change)))
}

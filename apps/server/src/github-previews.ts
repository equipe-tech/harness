import type {
  GitHubItemStatus,
  GitHubItemTarget,
  GitHubPreview,
  GitHubRemote,
  GitHubSubject,
  GitHubTarget,
} from '@harness/contracts/github-links'
import { GitHubSegment } from '@harness/contracts/github-repositories'
import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Clock, Context, Effect, Layer, Option, Schema } from 'effect'

import { git } from './git-checkout.ts'
import { gitHubActor } from './github-actor.ts'
import { gitHubApi, gitHubRemote } from './github-cli.ts'
import { gitHubTransport } from './github-graphql.ts'
import { gitHubItems } from './github-items.ts'
import { unavailable } from './workspace-unavailable.ts'

const User = Schema.NullOr(Schema.Struct({ login: Schema.String, avatar_url: Schema.String }))

const Issue = Schema.Struct({
  title: Schema.String,
  state: Schema.String,
  state_reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
  user: User,
  created_at: Schema.String,
  draft: Schema.optionalKey(Schema.Boolean),
  pull_request: Schema.optionalKey(Schema.Struct({ merged_at: Schema.NullOr(Schema.String) })),
})

const Comment = Schema.Struct({
  issue_url: Schema.optionalKey(Schema.String),
  pull_request_url: Schema.optionalKey(Schema.String),
  user: User,
  created_at: Schema.String,
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const Review = Schema.Struct({
  user: User,
  state: Schema.String,
  submitted_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const Commit = Schema.Struct({
  sha: Schema.String,
  author: User,
  commit: Schema.Struct({
    message: Schema.String,
    author: Schema.NullOr(Schema.Struct({ name: Schema.String, date: Schema.String })),
  }),
})

const decodeIssue = Schema.decodeUnknownOption(Schema.fromJsonString(Issue))

const decodeComment = Schema.decodeUnknownOption(Schema.fromJsonString(Comment))

const decodeReview = Schema.decodeUnknownOption(Schema.fromJsonString(Review))

const decodeCommit = Schema.decodeUnknownOption(Schema.fromJsonString(Commit))

const decodeCommitPage = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ sha: Schema.String }))),
)

const commitsPerPage = 100

const isSegment = Schema.is(GitHubSegment)

type Entry = GitHubPreview['entry']

type Item = GitHubPreview['item']

const excerptLength = 280

const excerpt = (body: string | null | undefined) => {
  const text = (body ?? '')
    .replaceAll(/<!--[\s\S]*?-->/gu, '')
    .replaceAll(/<\/?[A-Za-z][^>]*>/gu, '')
    .replaceAll(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replaceAll(/^\s{0,3}(?:#{1,6}|>)\s+/gmu, '')
    .replaceAll(/\*\*|__|~~|`/gu, '')
    .replaceAll(/\s+/gu, ' ')
    .trim()

  return text.length > excerptLength ? `${text.slice(0, excerptLength - 1).trimEnd()}…` : text
}

const actor = (user: typeof User.Type) =>
  user === null ? null : gitHubActor(user.login, user.avatar_url)

const timeOf = (value: string | null | undefined) => {
  const time = value === null || value === undefined ? Number.NaN : Date.parse(value)

  return Number.isNaN(time) ? Effect.fail(unavailable()) : Effect.succeed(time)
}

const issueItem = (issue: typeof Issue.Type, number: number): Item => {
  if (issue.pull_request === undefined) {
    return {
      _tag: 'Issue',
      number,
      state:
        issue.state === 'open'
          ? 'Open'
          : issue.state_reason === 'not_planned'
            ? 'NotPlanned'
            : 'Completed',
    }
  }

  return {
    _tag: 'PullRequest',
    number,
    state:
      issue.pull_request.merged_at !== null
        ? 'Merged'
        : issue.state === 'closed'
          ? 'Closed'
          : issue.draft === true
            ? 'Draft'
            : 'Open',
  }
}

const reviewAction = (state: string): Entry['action'] => {
  switch (state) {
    case 'APPROVED':
      return 'Approved'
    case 'CHANGES_REQUESTED':
      return 'RequestedChanges'
    default:
      return 'Reviewed'
  }
}

const commitEntry = (commit: typeof Commit.Type) =>
  Effect.map(timeOf(commit.commit.author?.date), (at): Entry => ({
    action: 'Committed',
    author:
      actor(commit.author) ??
      (commit.commit.author === null
        ? null
        : { login: commit.commit.author.name, avatarUrl: null }),
    at,
    text: commit.commit.message.split('\n', 1)[0]?.trim() ?? '',
  }))

export class GitHubPreviews extends Context.Service<
  GitHubPreviews,
  {
    readonly remote: (id: ThreadId) => Effect.Effect<GitHubRemote | null, WorkspaceError>
    readonly items: (
      items: ReadonlyArray<GitHubItemTarget>,
    ) => Effect.Effect<ReadonlyArray<GitHubItemStatus | null>, WorkspaceError>
    readonly preview: (target: GitHubTarget) => Effect.Effect<GitHubPreview, WorkspaceError>
  }
>()('@harness/server/GitHubPreviews') {
  static readonly readOnly = Layer.succeed(GitHubPreviews, {
    remote: () => Effect.succeed(null),
    items: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    preview: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  })

  static readonly make = (command: string) =>
    Layer.effect(
      GitHubPreviews,
      Effect.gen(function* () {
        const catalog = yield* ThreadCatalog
        const api = yield* gitHubApi(command)
        const items = gitHubItems(yield* gitHubTransport(command))

        const remote = (id: ThreadId) =>
          catalog.find(id).pipe(
            Effect.mapError(unavailable),
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.fail(new WorkspaceError({ reason: 'NotFound' })),
                onSome: ({ cwd }) =>
                  git(cwd, ['remote', 'get-url', 'origin']).pipe(
                    Effect.map((url) => {
                      const found = gitHubRemote(url)

                      return found !== undefined && isSegment(found.owner) && isSegment(found.name)
                        ? found
                        : null
                    }),
                    Effect.orElseSucceed(() => null),
                  ),
              }),
            ),
          )

        const comment = (base: string, number: number, group: 'issues' | 'pulls', id: number) =>
          Effect.gen(function* () {
            const row = yield* api(`${base}/${group}/comments/${id}`, [], decodeComment)
            const parent = group === 'issues' ? row.issue_url : row.pull_request_url
            const expected = `https://api.github.com/${base}/${group}/${number}`

            if (parent?.toLowerCase() !== expected.toLowerCase()) {
              return yield* Effect.fail(unavailable())
            }

            return {
              action: 'Commented',
              author: actor(row.user),
              at: yield* timeOf(row.created_at),
              text: excerpt(row.body),
            } satisfies Entry
          })

        const pullCommit = (base: string, number: number, sha: string) =>
          Effect.gen(function* () {
            const commit = yield* api(`${base}/commits/${sha}`, [], decodeCommit)

            for (let page = 1; ; page += 1) {
              const commits = yield* api(
                `${base}/pulls/${number}/commits?per_page=${commitsPerPage}&page=${page}`,
                [],
                decodeCommitPage,
              )

              if (commits.some((listed) => listed.sha === commit.sha)) {
                return yield* commitEntry(commit)
              }

              if (commits.length < commitsPerPage) {
                return yield* Effect.fail(unavailable())
              }
            }
          })

        const subjectEntry = (base: string, number: number, subject: GitHubSubject) => {
          switch (subject._tag) {
            case 'IssueComment':
              return comment(base, number, 'issues', subject.id)
            case 'ReviewComment':
              return comment(base, number, 'pulls', subject.id)
            case 'Review':
              return api(`${base}/pulls/${number}/reviews/${subject.id}`, [], decodeReview).pipe(
                Effect.flatMap((review) =>
                  Effect.map(timeOf(review.submitted_at), (at): Entry => ({
                    action: reviewAction(review.state),
                    author: actor(review.user),
                    at,
                    text: excerpt(review.body),
                  })),
                ),
              )
            case 'Commit':
              return pullCommit(base, number, subject.sha)
          }
        }

        const itemPreview = (target: Extract<GitHubTarget, { _tag: 'Item' }>, base: string) =>
          Effect.gen(function* () {
            const { issue, subject } = yield* Effect.all(
              {
                issue: api(`${base}/issues/${target.number}`, [], decodeIssue),
                subject:
                  target.subject === undefined
                    ? Effect.succeed(undefined)
                    : subjectEntry(base, target.number, target.subject),
              },
              { concurrency: 2 },
            )

            const entry: Entry = subject ?? {
              action: 'Opened',
              author: actor(issue.user),
              at: yield* timeOf(issue.created_at),
              text: issue.title,
            }

            return { item: issueItem(issue, target.number), entry }
          })

        const commitPreview = (target: Extract<GitHubTarget, { _tag: 'Commit' }>, base: string) =>
          api(`${base}/commits/${target.sha}`, [], decodeCommit).pipe(
            Effect.flatMap((commit) =>
              Effect.map(commitEntry(commit), (entry) => ({
                item: { _tag: 'Commit' as const, sha: commit.sha },
                entry,
              })),
            ),
          )

        const preview = (target: GitHubTarget) =>
          Effect.gen(function* () {
            const base = `repos/${target.owner}/${target.name}`

            const { item, entry } =
              target._tag === 'Item'
                ? yield* itemPreview(target, base)
                : yield* commitPreview(target, base)

            return {
              repository: `${target.owner}/${target.name}`,
              item,
              entry,
              checkedAt: yield* Clock.currentTimeMillis,
            }
          })

        return { remote, items, preview }
      }),
    )

  static readonly layer = GitHubPreviews.make('gh')
}

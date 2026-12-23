import { PullRequestError } from '@harness/contracts/pull-request'
import type {
  MergeMethod,
  MergePullRequest,
  PullRequestTarget,
} from '@harness/contracts/pull-request'
import { Clock, Effect, Option, Schema } from 'effect'

import type { GitHubFailure, GitHubTransport } from './github-graphql.ts'
import type { PullRequestReader } from './pull-request-lookup.ts'
import { layerOf } from './pull-request-node.ts'
import type { PullRequestRecord } from './pull-request-node.ts'

const markReadyMutation = `mutation($input: MarkPullRequestReadyForReviewInput!) {
  result: markPullRequestReadyForReview(input: $input) { pullRequest { id } }
}`

const mergeMutation = `mutation($input: MergePullRequestInput!) {
  result: mergePullRequest(input: $input) { pullRequest { id } }
}`

const enqueueMutation = `mutation($input: EnqueuePullRequestInput!) {
  result: enqueuePullRequest(input: $input) { mergeQueueEntry { id } }
}`

const decodeMutation = Schema.decodeUnknownOption(
  Schema.Struct({ result: Schema.Record(Schema.String, Schema.Unknown) }),
)

const decodeEnqueue = Schema.decodeUnknownOption(
  Schema.Struct({
    result: Schema.Struct({ mergeQueueEntry: Schema.Struct({ id: Schema.NonEmptyString }) }),
  }),
)

const decodeAsyncMerge = Schema.decodeUnknownOption(
  Schema.Struct({
    status: Schema.Literals(['pending', 'merged', 'enqueued', 'failed']),
    details: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          uuid: Schema.optionalKey(Schema.NullOr(Schema.String)),
          message: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  }),
)

const completionWindow = 5 * 60_000

export const refused = (detail: string, reason: PullRequestError['reason'] = 'Refused') =>
  new PullRequestError({ reason, detail })

export const changed = () =>
  refused('The pull request changed. Review it again before you continue.', 'Changed')

const unsupported = () =>
  refused('GitHub cannot merge this stack from here. Merge it on GitHub.', 'Unsupported')

export const unconfirmed = () =>
  refused('GitHub did not confirm the request. Check the pull request before you try again.')

const baseOf = (record: PullRequestRecord) => record.stack?.baseRefName ?? record.baseRefName

const landedAs = (confirmed: PullRequestRecord) => (record: PullRequestRecord) => {
  if (record.headRefOid !== confirmed.headRefOid || baseOf(record) !== baseOf(confirmed)) {
    return Option.none()
  }

  if (record.state === 'MERGED') {
    return Option.some('Merged' as const)
  }

  return record.isInMergeQueue ? Option.some('Queued' as const) : Option.none()
}

const mergeabilityBlock = (record: PullRequestRecord, queued: boolean) => {
  const { number } = record

  switch (layerOf(record).merge) {
    case 'Conflict':
      return refused(`Pull request #${number} has a merge conflict.`)
    case 'Unknown':
      return refused(`GitHub is still checking pull request #${number}. Try again in a moment.`)
    case 'Blocked':
      return queued ? null : refused(`Pull request #${number} is blocked by the repository rules.`)
    case 'Behind':
      return queued ? null : refused(`Pull request #${number} is behind its base branch.`)
    default:
      return null
  }
}

type Inspection = Effect.Success<ReturnType<PullRequestReader['inspect']>>

const landingBlock = ({ record, native }: Option.Option.Value<Inspection>) => {
  const landing = native === null ? [record] : native.layers.slice(0, native.position)

  if (landing.filter(({ state }) => state === 'OPEN').length > 1) {
    return unsupported()
  }

  const closed = landing.find(({ state }) => state === 'CLOSED')

  return closed === undefined ? null : refused(`Pull request #${closed.number} is closed.`)
}

const targetBlock = (record: PullRequestRecord, head: string, queued: boolean) => {
  if (record.headRefOid !== head) {
    return changed()
  }

  return record.isDraft
    ? refused(`Pull request #${record.number} is a draft.`)
    : mergeabilityBlock(record, queued)
}

const objection = (
  placed: Option.Option.Value<Inspection>,
  { base, head, queued }: Pick<MergePullRequest, 'base' | 'head' | 'queued'>,
) => {
  const { record, native, usesQueue } = placed

  if (record.state !== 'OPEN') {
    return refused(`Pull request #${record.number} is already ${record.state.toLowerCase()}.`)
  }

  if (record.stack && native === null) {
    return refused('GitHub returned an incomplete stack.')
  }

  if (baseOf(record) !== base || usesQueue !== queued) {
    return changed()
  }

  return landingBlock(placed) ?? targetBlock(record, head, usesQueue)
}

export const pullRequestWrites = (transport: GitHubTransport, reader: PullRequestReader) => {
  const inspect = (target: PullRequestTarget, alongside?: ReadonlyArray<number>) =>
    reader.inspect(target, alongside).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(refused('GitHub did not return this pull request.')),
          onSome: (placed) => Effect.succeed(placed),
        }),
      ),
    )

  const confirmed = <A>(
    target: PullRequestTarget,
    confirm: (record: PullRequestRecord) => Option.Option<A>,
  ) =>
    inspect(target).pipe(
      Effect.option,
      Effect.flatMap((placed) => {
        const outcome = Option.flatMap(placed, ({ record }) => confirm(record))

        return Option.isSome(outcome) ? Effect.succeed(outcome.value) : Effect.fail(unconfirmed())
      }),
    )

  const settle = <A>(
    failure: GitHubFailure,
    target: PullRequestTarget,
    confirm: (record: PullRequestRecord) => Option.Option<A>,
  ): Effect.Effect<A, PullRequestError | GitHubFailure> => {
    switch (failure.hold.reason) {
      case 'Refused':
        return Effect.fail(refused(failure.detail))
      case 'Offline':
        return confirmed(target, confirm)
      default:
        return Effect.fail(failure)
    }
  }

  const mutate = <A>(
    mutation: {
      readonly document: string
      readonly input: Readonly<Record<string, string>>
      readonly acknowledged: (data: unknown) => Option.Option<unknown>
      readonly outcome: A
    },
    target: PullRequestTarget,
    confirm: (record: PullRequestRecord) => Option.Option<A>,
  ) =>
    transport.graphql(mutation.document, { input: mutation.input }).pipe(
      Effect.flatMap((reply) =>
        Option.isSome(mutation.acknowledged(reply.data))
          ? Effect.succeed(mutation.outcome)
          : Effect.fail(reply.failure),
      ),
      Effect.catchTag('GitHubFailure', (failure) => settle(failure, target, confirm)),
    )

  const readyAt = (target: PullRequestTarget, head: string) =>
    Effect.gen(function* () {
      const { record } = yield* inspect(target)

      if (record.headRefOid !== head) {
        return yield* changed()
      }

      if (record.state !== 'OPEN') {
        return yield* refused(`Pull request #${record.number} is no longer open.`)
      }

      if (record.isDraft) {
        yield* mutate(
          {
            document: markReadyMutation,
            input: { pullRequestId: record.id },
            acknowledged: decodeMutation,
            outcome: true,
          },
          target,
          (fresh) => (fresh.isDraft ? Option.none() : Option.some(true)),
        )
      }
    })

  const readMerge = (path: string) =>
    Effect.gen(function* () {
      const reply = yield* transport.rest('GET', path)
      const result = decodeAsyncMerge(reply.body)

      if (Option.isSome(result)) {
        return result
      }

      return yield* reply.status === 404 ? unsupported() : reply.failure
    }).pipe(
      Effect.catchTag('GitHubFailure', (failure) =>
        failure.hold.reason === 'Offline' || failure.hold.reason === 'RateLimited'
          ? Effect.succeedNone
          : Effect.fail(failure),
      ),
    )

  const rejection = (message: string | null | undefined) =>
    refused(transport.oneLine(message ?? 'GitHub could not merge the pull request.'))

  const follow = (path: string) =>
    Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + completionWindow

      for (let delay = 1000; ; delay = Math.min(delay * 2, 10_000)) {
        yield* Effect.sleep(delay)

        const result = Option.getOrUndefined(yield* readMerge(path))

        if (result?.status === 'merged') {
          return 'Merged' as const
        }

        if (result?.status === 'enqueued') {
          return 'Queued' as const
        }

        if (result?.status === 'failed') {
          return yield* rejection(result.details?.message)
        }

        if ((yield* Clock.currentTimeMillis) >= deadline) {
          return yield* refused(
            'GitHub is still working on this merge. Check the pull request on GitHub.',
          )
        }
      }
    })

  const mergeStack = (
    target: PullRequestTarget,
    body: Readonly<Record<string, string>>,
    confirm: ReturnType<typeof landedAs>,
  ) =>
    Effect.gen(function* () {
      const path = `repos/${target.owner}/${target.name}/pulls/${target.number}/merge-async`

      const reply = yield* transport.rest('PUT', path, body)

      if (reply.status === 409) {
        return yield* refused('GitHub is already merging this pull request. Check it on GitHub.')
      }

      const result = decodeAsyncMerge(reply.body)

      if (Option.isNone(result)) {
        return yield* reply.status === 404 ? unsupported() : reply.failure
      }

      const { status, details } = result.value

      if (status === 'merged') {
        return { outcome: 'Merged' as const }
      }

      if (status === 'enqueued') {
        return { outcome: 'Queued' as const }
      }

      if (status === 'failed') {
        return yield* rejection(details?.message)
      }

      return details?.uuid
        ? {
            outcome: 'Started' as const,
            completion: follow(`${path}/${encodeURIComponent(details.uuid)}`),
          }
        : yield* unconfirmed()
    }).pipe(
      Effect.catchTag('GitHubFailure', (failure) =>
        Effect.map(settle(failure, target, confirm), (outcome) => ({ outcome })),
      ),
    )

  const land = (target: PullRequestTarget, record: PullRequestRecord, method: MergeMethod | null) =>
    Effect.gen(function* () {
      if (record.stack) {
        const sha = record.headRefOid

        return yield* mergeStack(
          target,
          method === null
            ? { sha, merge_action: 'merge_queue' }
            : { sha, merge_action: 'direct_merge', merge_method: method.toLowerCase() },
          landedAs(record),
        )
      }

      const input = { pullRequestId: record.id, expectedHeadOid: record.headRefOid }

      const outcome = yield* mutate<'Merged' | 'Queued'>(
        method === null
          ? { document: enqueueMutation, input, acknowledged: decodeEnqueue, outcome: 'Queued' }
          : {
              document: mergeMutation,
              input: { ...input, mergeMethod: method.toUpperCase() },
              acknowledged: decodeMutation,
              outcome: 'Merged',
            },
        target,
        landedAs(record),
      )

      return { outcome }
    })

  const cleared = (request: Omit<MergePullRequest, 'id'>, alongside?: ReadonlyArray<number>) =>
    Effect.gen(function* () {
      const placed = yield* inspect(request.target, alongside)
      const refusal = objection(placed, request)

      return refusal === null ? placed : yield* refusal
    })

  const submit = (request: Omit<MergePullRequest, 'id'>) =>
    Effect.gen(function* () {
      const first = yield* cleared(request)

      const { record, settings } =
        first.native === null
          ? first
          : yield* cleared(
              request,
              first.native.layers.map((layer) => layer.number),
            )

      if (request.queued) {
        return yield* land(request.target, record, null)
      }

      const chosen = request.method ?? settings.methods[0]

      return chosen === undefined
        ? yield* refused('This repository allows no merge method.')
        : yield* land(request.target, record, chosen)
    })

  const markReady = (target: PullRequestTarget, head: string) =>
    Effect.flatMap(transport.signIn, (pinned) => pinned(readyAt(target, head)))

  const merge = (request: Omit<MergePullRequest, 'id'>) =>
    Effect.gen(function* () {
      const pinned = yield* transport.signIn
      const start = yield* pinned(submit(request))

      return 'completion' in start ? { ...start, completion: pinned(start.completion) } : start
    })

  return { markReady, merge }
}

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

const refused = (detail: string, reason: PullRequestError['reason'] = 'Refused') =>
  new PullRequestError({ reason, detail })

const changed = () =>
  refused('The pull request changed. Review it again before you continue.', 'Changed')

const unsupported = () =>
  refused('GitHub cannot merge this stack from here. Merge it on GitHub.', 'Unsupported')

const unconfirmed = () =>
  refused('GitHub did not confirm the request. Check the pull request before you try again.')

const landed = (record: PullRequestRecord) => {
  if (record.state === 'MERGED') {
    return Option.some('Merged' as const)
  }

  return record.isInMergeQueue ? Option.some('Queued' as const) : Option.none()
}

const landingBlock = (
  landing: ReadonlyArray<PullRequestRecord>,
  confirmed: MergePullRequest['layers'],
  queued: boolean,
) => {
  const open = landing.filter(({ state }) => state === 'OPEN')

  const unchanged =
    open.length === confirmed.length &&
    open.every((layer) =>
      confirmed.some(({ number, head }) => number === layer.number && head === layer.headRefOid),
    )

  if (!unchanged) {
    return changed()
  }

  const closed = landing.find(({ state }) => state === 'CLOSED')

  if (closed !== undefined) {
    return refused(`Pull request #${closed.number} is closed.`)
  }

  const draft = open.find(({ isDraft }) => isDraft)

  if (draft !== undefined) {
    return refused(`Pull request #${draft.number} is a draft.`)
  }

  return mergeabilityBlock(open, queued)
}

const mergeabilityBlock = (open: ReadonlyArray<PullRequestRecord>, queued: boolean) => {
  const states = open.map((record) => ({ number: record.number, merge: layerOf(record).merge }))
  const conflicted = states.find(({ merge }) => merge === 'Conflict')

  if (conflicted !== undefined) {
    return refused(`Pull request #${conflicted.number} has a merge conflict.`)
  }

  const unsettled = states.find(({ merge }) => merge === 'Unknown')

  if (unsettled !== undefined) {
    return refused(
      `GitHub is still checking pull request #${unsettled.number}. Try again in a moment.`,
    )
  }

  const held = queued
    ? undefined
    : states.find(({ merge }) => merge === 'Blocked' || merge === 'Behind')

  if (held === undefined) {
    return null
  }

  return refused(
    held.merge === 'Blocked'
      ? `Pull request #${held.number} is blocked by the repository rules.`
      : `Pull request #${held.number} is behind its base branch.`,
  )
}

type Inspection = Effect.Success<ReturnType<PullRequestReader['inspect']>>

const objection = (
  { record, native, usesQueue }: Option.Option.Value<Inspection>,
  { base, layers }: Pick<MergePullRequest, 'base' | 'layers'>,
) => {
  if (record.state !== 'OPEN') {
    return refused(`Pull request #${record.number} is already ${record.state.toLowerCase()}.`)
  }

  if (record.stack && native === null) {
    return refused('GitHub returned an incomplete stack.')
  }

  if ((record.stack?.baseRefName ?? record.baseRefName) !== base) {
    return changed()
  }

  const landing = native === null ? [record] : native.layers.slice(0, native.position)

  return landingBlock(landing, layers, usesQueue)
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
      readonly outcome: A
    },
    target: PullRequestTarget,
    confirm: (record: PullRequestRecord) => Option.Option<A>,
  ) =>
    transport.graphql(mutation.document, { input: mutation.input }).pipe(
      Effect.flatMap((reply) =>
        Option.isSome(decodeMutation(reply.data))
          ? Effect.succeed(mutation.outcome)
          : Effect.fail(reply.failure),
      ),
      Effect.catchTag('GitHubFailure', (failure) => settle(failure, target, confirm)),
    )

  const markReady = (target: PullRequestTarget, head: string) =>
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
          { document: markReadyMutation, input: { pullRequestId: record.id }, outcome: true },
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

  const mergeStack = (target: PullRequestTarget, body: Readonly<Record<string, string>>) =>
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
        Effect.map(settle(failure, target, landed), (outcome) => ({ outcome })),
      ),
    )

  const land = (target: PullRequestTarget, record: PullRequestRecord, method: MergeMethod | null) =>
    Effect.gen(function* () {
      if (record.stack) {
        const body = { sha: record.headRefOid, merge_action: 'default' }

        return yield* mergeStack(
          target,
          method === null ? body : { ...body, merge_method: method.toLowerCase() },
        )
      }

      const input = { pullRequestId: record.id, expectedHeadOid: record.headRefOid }

      const outcome = yield* mutate<'Merged' | 'Queued'>(
        method === null
          ? { document: enqueueMutation, input, outcome: 'Queued' }
          : {
              document: mergeMutation,
              input: { ...input, mergeMethod: method.toUpperCase() },
              outcome: 'Merged',
            },
        target,
        landed,
      )

      return { outcome }
    })

  const cleared = (request: Omit<MergePullRequest, 'id'>, alongside?: ReadonlyArray<number>) =>
    Effect.gen(function* () {
      const placed = yield* inspect(request.target, alongside)
      const refusal = objection(placed, request)

      return refusal === null ? placed : yield* refusal
    })

  const merge = (request: Omit<MergePullRequest, 'id'>) =>
    Effect.gen(function* () {
      const first = yield* cleared(request)

      const { record, settings, usesQueue } =
        first.native === null
          ? first
          : yield* cleared(
              request,
              first.native.layers.map((layer) => layer.number),
            )

      if (usesQueue) {
        return yield* land(request.target, record, null)
      }

      const chosen = request.method ?? settings.methods[0]

      return chosen === undefined
        ? yield* refused('This repository allows no merge method.')
        : yield* land(request.target, record, chosen)
    })

  return { markReady, merge }
}

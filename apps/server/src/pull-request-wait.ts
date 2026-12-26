import type { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ThreadId } from '@harness/contracts/ids'
import type {
  PullRequest,
  PullRequestHold,
  PullRequestTarget,
} from '@harness/contracts/pull-request'
import { pullRequestStatus } from '@harness/contracts/pull-request-status'
import type {
  PullRequestReading,
  PullRequestReport,
  PullRequestWait,
  WatchOutcome,
} from '@harness/contracts/thread-watch'
import { Clock, Deferred, Effect, Equal, Option, Queue, String as Str, Struct } from 'effect'
import type { Scope } from 'effect'

import { judgePullRequest } from './pull-request-judgment.ts'
import type { Judgment } from './pull-request-judgment.ts'

export type WantedPullRequest = {
  readonly number?: number
  readonly repository?: string
}

export type PullRequestFeed = {
  readonly find: (
    thread: ThreadId,
    wanted: WantedPullRequest,
  ) => Effect.Effect<PullRequest, ToolFailure>
  readonly read: (
    target: PullRequestTarget,
    now: number,
  ) => {
    readonly pullRequest: PullRequest | undefined
    readonly partial: boolean
    readonly hold: PullRequestHold | null
  }
  readonly follow: (
    thread: ThreadId,
    target: PullRequestTarget,
    changed: () => void,
  ) => Effect.Effect<void, never, Scope.Scope>
}

const nameLimit = 20
const nameLength = 120

const conditionNames = { checks: 'checks', merged: 'merge' } satisfies Record<
  PullRequestWait['until'],
  string
>

export const waitName = ({ until, number }: Pick<PullRequestWait, 'until' | 'number'>) =>
  `#${number} ${conditionNames[until]}`

const results: Record<PullRequestReport['end'], WatchOutcome['result']> = {
  merged: 'met',
  checksPassed: 'met',
  checksFailed: 'failed',
  closed: 'failed',
  leftQueue: 'failed',
  blocked: 'failed',
  timedOut: 'timedOut',
}

export const readingOf = (
  target: Pick<PullRequestWait, 'owner' | 'name' | 'number' | 'until'>,
  pullRequest?: PullRequest,
  hold: PullRequestHold | null = null,
): PullRequestReading => {
  const failing = pullRequest?.checkRuns.filter(({ state }) => state === 'Failing') ?? []

  return {
    ...Struct.pick(target, ['owner', 'name', 'number', 'until']),
    ...(pullRequest && { head: pullRequest.head, status: pullRequestStatus(pullRequest).kind }),
    failed: failing.length,
    failedChecks: failing
      .slice(0, nameLimit)
      .map(({ name }) => name.replaceAll(/\s+/gu, ' ').slice(0, nameLength)),
    ...(hold && { unreadable: hold.reason }),
  }
}

export const readingLog = (reading: PullRequestReading) => {
  const { owner, name, number, head, status, failedChecks, failed, unreadable } = reading

  return [
    `${owner}/${name}#${number}`,
    ...(head === undefined ? [] : [`Commit: ${head.slice(0, 7)}`]),
    ...(status === undefined ? [] : [`Status: ${Str.noCase(status)}`]),
    ...(failed === 0 ? [] : [`Failed checks: ${failed}`, ...failedChecks]),
    ...(unreadable === undefined ? [] : [`GitHub: ${Str.noCase(unreadable)}`]),
  ].join('\n')
}

type Wait = {
  readonly thread: ThreadId
  readonly target: PullRequestWait
  readonly since: number
  readonly deadline: number
}

const ended = (
  reading: PullRequestReading,
  end: PullRequestReport['end'],
  finishedAt: number,
): WatchOutcome => ({
  result: results[end],
  output: '',
  pullRequest: { ...reading, end },
  finishedAt,
})

const sameIdentity = ({ known }: PullRequestWait, { id }: PullRequest) =>
  known.id === undefined || id === undefined || known.id === id

const freshSince = (
  { target, since }: Pick<Wait, 'target' | 'since'>,
  pullRequest: PullRequest | undefined,
) =>
  pullRequest &&
  sameIdentity(target, pullRequest) &&
  (pullRequest.state === 'Merged' || pullRequest.observedAt >= since)
    ? pullRequest
    : undefined

const settles = ({ state, observedAt }: PullRequest, partial: boolean, deadline: number) =>
  state === 'Merged' || (observedAt <= deadline && (state === 'Closed' || !partial))

export const awaitPullRequest = (
  feeds: Deferred.Deferred<PullRequestFeed>,
  { thread, target, since, deadline }: Wait,
  progressed: (reading: PullRequestReading) => void,
) =>
  Effect.gen(function* () {
    const remaining = Effect.map(Clock.currentTimeMillis, (now) => Math.max(deadline - now, 0))

    const connected = yield* Deferred.await(feeds).pipe(Effect.timeoutOption(yield* remaining))

    if (Option.isNone(connected)) {
      return ended(readingOf(target), 'timedOut', yield* Clock.currentTimeMillis)
    }

    const feed = connected.value
    const changes = yield* Queue.sliding<void>(1)

    yield* feed.follow(thread, target, () => {
      Queue.offerUnsafe(changes, undefined)
    })

    let judgment: Judgment = { known: target.known }
    let last: PullRequestReading | undefined

    while (true) {
      const now = yield* Clock.currentTimeMillis
      const { pullRequest, partial, hold } = feed.read(target, now)

      const current = freshSince({ target, since }, pullRequest)

      if (current && settles(current, partial, deadline)) {
        const judged = judgePullRequest(target.until, judgment, current)

        judgment = judged.judgment

        if (judged.found) {
          const { end, status } = judged.found

          return ended({ ...readingOf(target, current), status }, end, now)
        }
      }

      const reading = readingOf(target, current, hold)

      if (now >= deadline) {
        return ended(reading, 'timedOut', now)
      }

      if (!Equal.equals(reading, last)) {
        last = reading

        progressed(reading)
      }

      yield* Queue.take(changes).pipe(Effect.timeoutOption(yield* remaining))
    }
  }).pipe(Effect.scoped)

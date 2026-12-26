import type { PullRequestHold } from '@harness/contracts/pull-request'

const second = 1000
const minute = 60 * second

export type ReadFacts = {
  readonly watched: boolean
  readonly urgent: boolean
  readonly activeAt: number | null
  readonly ended: boolean
  readonly awaited?: true
}

export type ReadRequest = 'Auto' | 'Manual'

export type ReadState = {
  readonly readAt: number | undefined
  readonly request: ReadRequest | undefined
  readonly mergeTime: boolean
}

export type Backoff = {
  readonly failures: number
  readonly retryAt: number
  readonly hold: PullRequestHold | null
}

export const settled: Backoff = { failures: 0, retryAt: 0, hold: null }

const interval = (facts: ReadFacts, connected: boolean, now: number) => {
  if (facts.awaited) {
    return 30 * second
  }

  if (facts.ended) {
    return null
  }

  if (!connected) {
    return 10 * minute
  }

  if (facts.urgent || facts.watched) {
    return 30 * second
  }

  return facts.activeAt !== null && now - facts.activeAt < 30 * minute ? 2 * minute : 10 * minute
}

export const readDue = (
  facts: ReadFacts,
  { readAt, request, mergeTime }: ReadState,
  connected: boolean,
  now: number,
) => {
  if (mergeTime && (readAt === undefined || now - readAt >= 10 * minute)) {
    return true
  }

  if (request === 'Manual' || (request === 'Auto' && (connected || facts.awaited))) {
    return true
  }

  const every = interval(facts, connected, now)

  return every !== null && (readAt === undefined || now - readAt >= every)
}

export const readSoon = (
  facts: ReadFacts,
  { readAt }: ReadState,
  connected: boolean,
  now: number,
) => {
  const every = interval(facts, connected, now)

  return every !== null && (readAt === undefined || now - readAt >= every / 2)
}

const resetAt = (hold: PullRequestHold | null, now: number) =>
  hold?.reason === 'RateLimited' && hold.until !== null && hold.until > now ? hold.until : null

export const backedOff = (previous: Backoff, hold: PullRequestHold, now: number): Backoff => {
  const failures = previous.failures + 1

  return {
    failures,
    hold,
    retryAt: resetAt(hold, now) ?? now + Math.min(15 * minute, minute * 2 ** (failures - 1)),
  }
}

export const readBlocked = ({ retryAt, hold }: Backoff, manual: boolean, now: number) =>
  now < retryAt && (!manual || resetAt(hold, now) !== null)

import type { PullRequestHold } from '@harness/contracts/pull-request'

const confirmEvery = 60_000

export const makePullRequestLimits = (
  reserve: (now: number) => PullRequestHold | null,
  publish: () => void,
) => {
  const lapses = new Set<number>()
  let limit: PullRequestHold | undefined
  let confirmedAt = 0

  const limited = (now: number) => (limit !== undefined && (limit.until ?? 0) > now ? limit : null)

  const announceReserve = (now: number) => {
    const until = reserve(now)?.until ?? null

    if (until !== null && !lapses.has(until)) {
      lapses.add(until)

      publish()
    }
  }

  return {
    limited,
    confirms: (now: number) => {
      if (reserve(now) === null || now - confirmedAt < confirmEvery) {
        return false
      }

      confirmedAt = now

      return true
    },
    confirmed: (now: number) => {
      if (reserve(now) === null) {
        publish()
      }
    },
    waiting: (now: number) => limited(now) ?? reserve(now),
    held: (hold: PullRequestHold, now: number) => {
      if (hold.until === null || hold.until <= now) {
        return
      }

      lapses.add(hold.until)

      if (hold.reason === 'RateLimited' && hold.until > (limit?.until ?? 0)) {
        limit = hold
      }
    },
    announce: (now: number) => {
      const passed = [...lapses].filter((until) => until <= now)

      for (const until of passed) {
        lapses.delete(until)
      }

      if (passed.length > 0) {
        publish()
      }

      announceReserve(now)
    },
  }
}

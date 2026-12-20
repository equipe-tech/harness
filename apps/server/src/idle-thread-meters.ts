import { Clock, Effect, Equal } from 'effect'

import type { MeterSources } from './workspace-meters.ts'

export const watchMeters = (sources: MeterSources) => {
  let previous: ReadonlyArray<readonly [string, string]> | undefined
  let changed = false
  let lastCheck = 0
  let expiresAt = Infinity

  const accounts = Effect.map(sources.accounts, (listed) => {
    const current = listed.map(({ provider, id }) => [provider, id] as const)

    if (previous !== undefined && !Equal.equals(previous, current)) {
      changed = true
    }

    previous = current

    return listed
  })

  const reset = () => {
    previous = undefined

    expiresAt = Infinity

    changed = false
  }

  const refresh = Effect.gen(function* () {
    if (previous !== undefined) {
      yield* accounts
    }

    const now = yield* Clock.currentTimeMillis
    const due = changed || now >= expiresAt || now < lastCheck

    lastCheck = now

    return due
  })

  const tracked: MeterSources = {
    ...sources,
    accounts,
    quotaChanges: {
      expires: (deadline) => {
        expiresAt = Math.min(expiresAt, deadline)
      },
      retry: () => {
        changed = true
      },
    },
  }

  return { sources: tracked, refresh, reset }
}

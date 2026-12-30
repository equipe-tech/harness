import type { ThreadId } from '@harness/contracts/ids'
import type {
  ObserverOutcome,
  ObserverReport,
  ObserverSpend,
  SuggestionReview,
} from '@harness/contracts/observer-report'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import { addedAmounts, mergedCost } from './usage-amounts.ts'
import type { OriginalRecord, UsageGroup, UsageIndex, UsageScope } from './usage-index.ts'
import { promptThresholds, usageCost } from './usage-prices.ts'
import type { PriceTable } from './usage-prices.ts'

const progressKey = 'decision_observations'
const pageSize = 500

type MeasuredObservation = {
  readonly sequence: number
  readonly id: string
  readonly thread: string | null
  readonly project: string
  readonly model: string
  readonly at: number
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly cacheWriteHour: number
}

const observationRecord = ({
  sequence: _,
  id,
  thread,
  ...measured
}: MeasuredObservation): OriginalRecord => ({
  ...measured,
  id: `observer:${id}`,
  source: 'Harness',
  provider: measured.model.startsWith('claude') ? 'Claude' : 'Codex',
  session: thread ?? '',
  speed: 'standard',
})

export const indexObservations = Effect.fnUntraced(function* (index: UsageIndex) {
  const sql = yield* SqlClient.SqlClient

  const [table] =
    yield* sql`SELECT 1 FROM sqlite_schema WHERE type='table' AND name='decision_observations'`

  if (!table) {
    return
  }

  let after = (yield* index.threads).get(progressKey) ?? 0

  while (true) {
    const rows = yield* sql<MeasuredObservation>`
      SELECT sequence, id, thread_id AS thread, project, model, at, input, output,
        cache_read AS "cacheRead", cache_write AS "cacheWrite",
        cache_write_hour AS "cacheWriteHour"
      FROM decision_observations
      WHERE sequence > ${after} AND input IS NOT NULL
      ORDER BY sequence LIMIT ${pageSize}
    `

    const last = rows.at(-1)

    if (!last) {
      return
    }

    after = last.sequence

    yield* index.saveThread(progressKey, after, rows.map(observationRecord))
  }
})

const nothingSpent: ObserverSpend = {
  responses: 0,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}

const spent = (groups: ReadonlyArray<UsageGroup>, prices: PriceTable): ObserverSpend => {
  let total: ObserverSpend | undefined

  for (const group of groups) {
    total = {
      responses: group.responses + (total?.responses ?? 0),
      tokens: addedAmounts(total?.tokens, group),
      ...mergedCost(total, usageCost(prices, group)),
    }
  }

  if (!total) {
    return nothingSpent
  }

  const { input, output, cacheRead, cacheWrite } = total.tokens

  return {
    ...total,
    tokens: {
      input: Math.round(input),
      output: Math.round(output),
      cacheRead: Math.round(cacheRead),
      cacheWrite: Math.round(cacheWrite),
    },
  }
}

const sessionThreads = (sql: SqlClient.SqlClient, thread: ThreadId) =>
  Effect.map(
    sql<{ readonly id: string }>`
      SELECT id FROM threads WHERE id = ${thread} OR (coordinator = ${thread} AND side_access IS NULL)
    `,
    (rows) => rows.map(({ id }) => id),
  )

const readObservations = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  thread: ThreadId | null,
) {
  const scope = thread === null ? sql`1` : sql`thread_id = ${thread}`

  const [first] = yield* sql<{ readonly since: number | null; readonly unmeasured: number }>`
    SELECT MIN(asked_at) AS since,
      COALESCE(SUM(outcome = 'Failed' AND input IS NULL), 0) AS unmeasured
    FROM decision_observations WHERE ${scope}
  `

  const outcomes = yield* sql<{ readonly outcome: ObserverOutcome; readonly count: number }>`
    SELECT outcome, COUNT(*) AS count FROM decision_observations WHERE ${scope}
    GROUP BY outcome ORDER BY outcome
  `

  const reviews = yield* sql<{ readonly review: SuggestionReview; readonly count: number }>`
    SELECT review, COUNT(*) AS count FROM decision_observations
    WHERE ${scope} AND review IS NOT NULL GROUP BY review ORDER BY review
  `

  return { since: first?.since ?? null, unmeasured: first?.unmeasured ?? 0, outcomes, reviews }
})

const earliest = (left: number | null, right: number | null) =>
  left === null || right === null ? (left ?? right) : Math.min(left, right)

export const readObserverReport = Effect.fnUntraced(function* (
  index: UsageIndex,
  thread: ThreadId | null,
) {
  const sql = yield* SqlClient.SqlClient
  const seen = yield* readObservations(sql, thread)
  const sessions = thread === null ? undefined : yield* sessionThreads(sql, thread)

  return yield* index.snapshot(
    Effect.gen(function* () {
      const since = earliest(seen.since, yield* index.guidedSince(sessions))

      if (since === null) {
        return {
          ...seen,
          observer: nothingSpent,
          guidance: nothingSpent,
          total: nothingSpent,
        } satisfies ObserverReport
      }

      const scope: UsageScope = { start: since, ...(sessions && { sessions }) }
      const prices = (yield* index.prices)?.prices ?? {}
      const thresholds = promptThresholds(prices)

      return {
        ...seen,
        since,
        observer: spent(yield* index.observerGroups(scope, thresholds), prices),
        guidance: spent(yield* index.guidanceGroups(scope, thresholds), prices),
        total: spent(yield* index.harnessGroups(scope, thresholds), prices),
      } satisfies ObserverReport
    }),
  )
})

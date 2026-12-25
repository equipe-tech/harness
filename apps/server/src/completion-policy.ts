import { BunFileSystem } from '@effect/platform-bun'
import {
  ReaderPriority,
  threadDatabaseReader,
  threadDatabaseWriter,
} from '@harness/agent-loop/thread-database'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadRuleChange, ThreadRules } from '@harness/contracts/thread-lifecycle'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { makeThreadLifecycle, workspaceFailure } from '@harness/thread-runtime/thread-lifecycle'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Clock, Effect, Equal, Option } from 'effect'
import { SqlClient } from 'effect/sql'

import { checkoutChecks, quiet } from './completion-policy-checkout.ts'
import {
  candidates,
  decide,
  inactive,
  linkedRequests,
  successfulRead,
} from './completion-policy-facts.ts'
import type { Candidate } from './completion-policy-facts.ts'
import type { PullRequests } from './pull-requests.ts'
import type { ThreadExecution } from './thread-execution.ts'
import { readRules, saveRule } from './thread-rules.ts'
import { unavailable } from './workspace-unavailable.ts'

const stale = () => new WorkspaceError({ reason: 'Busy' })

type Evaluation = {
  readonly candidate: Candidate
  readonly revision: string
  readonly rules: ThreadRules
  readonly now: number
  readonly trustedCheckout: Effect.Success<ReturnType<typeof checkoutChecks>>
}

export const makeCompletionPolicies = (
  database: string,
  authority: ThreadAuthority,
  execution: ThreadExecution['Service'],
  pullRequests: PullRequests['Service'],
) => {
  const reader = threadDatabaseReader(database)
  const lifecycle = makeThreadLifecycle(database, authority)

  const verify =
    (
      { candidate, revision }: Evaluation,
      links: Effect.Success<ReturnType<typeof linkedRequests>>,
      trusted: () => boolean,
    ) =>
    (sql: SqlClient.SqlClient) =>
      Effect.gen(function* () {
        const { id } = candidate
        const saved = yield* readRules(sql)
        const [current] = yield* candidates(sql, id)
        const observed = yield* linkedRequests(sql, id).pipe(Effect.mapError(unavailable))

        if (
          saved.revision !== revision ||
          !Equal.equals(current, candidate) ||
          !Equal.equals(observed, links) ||
          !quiet(execution, candidate) ||
          !trusted()
        ) {
          return yield* stale()
        }
      })

  const complete = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, evaluation: Evaluation) {
    const { candidate, rules, now, trustedCheckout } = evaluation
    const { id, cwd, sequence, lifecycle: prior } = candidate
    const links = yield* linkedRequests(sql, id)
    const reason = yield* decide(sql, candidate, rules, links, now)

    if (reason === 'MissingMergeTime') {
      pullRequests.requestMergeTime(id)

      return false
    }

    if (!reason || !(yield* successfulRead(sql, candidate)) || !quiet(execution, candidate)) {
      return false
    }

    const inspect = Effect.gen(function* () {
      yield* execution.checkout.use(cwd)

      if (yield* authority.isLive(id)) {
        return false
      }

      const trusted = yield* trustedCheckout(
        candidate,
        links.map(({ snapshot }) => snapshot),
      )

      if (!trusted || !trusted()) {
        return false
      }

      yield* lifecycle.change(
        { id, sequence, revision: prior?.revision ?? null, change: { _tag: 'Complete' } },
        { reason, guard: verify(evaluation, links, trusted) },
      )

      return true
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer))

    return Option.getOrElse(yield* execution.withIdleCheckout(cwd, inspect), () => false)
  })

  return {
    get: Effect.flatMap(SqlClient.SqlClient, readRules).pipe(
      Effect.map(({ rules }) => rules),
      Effect.provide(reader),
      Effect.mapError(workspaceFailure),
    ),
    update: (change: ThreadRuleChange) =>
      Effect.flatMap(SqlClient.SqlClient, (sql) => saveRule(sql, change)).pipe(
        Effect.provide(threadDatabaseWriter(database)),
        Effect.mapError(workspaceFailure),
      ),
    sweep: () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const { revision, rules } = yield* readRules(sql)

        if (!rules.merged && rules.inactivityDays === null) {
          return []
        }

        const now = yield* Clock.currentTimeMillis
        const rows = yield* candidates(sql)
        const trustedCheckout = yield* checkoutChecks(pullRequests, now, rows.length)
        const completed: Array<ThreadId> = []

        for (const candidate of rows) {
          if (!inactive(candidate, rules, now) && !(candidate.manual && rules.merged)) {
            continue
          }

          const evaluation = { candidate, revision, rules, now, trustedCheckout }

          if (yield* complete(sql, evaluation).pipe(Effect.orElseSucceed(() => false))) {
            completed.push(candidate.id)
          }
        }

        return completed
      }).pipe(Effect.provide(reader), Effect.provideService(ReaderPriority, 'Maintenance')),
  }
}

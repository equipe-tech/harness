import { BunFileSystem } from '@effect/platform-bun'
import {
  ReaderPriority,
  threadDatabaseReader,
  threadDatabaseWriter,
} from '@harness/agent-loop/thread-database'
import type { ThreadId } from '@harness/contracts/ids'
import type {
  CompletionDraft,
  CompletionMatch,
  CompletionPolicy,
  CompletionSettings,
} from '@harness/contracts/thread-lifecycle'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { threadSummaryTitle } from '@harness/contracts/workspace-sync'
import { checkCompletion, makeThreadLifecycle } from '@harness/thread-runtime/thread-lifecycle'
import { threadRunIsLive } from '@harness/thread-runtime/thread-runtime'
import { Clock, Effect, Equal, Option, Predicate } from 'effect'
import { SqlClient, SqlError } from 'effect/sql'

import { checkoutChecks, quiet } from './completion-policy-checkout.ts'
import {
  candidates,
  decide,
  hold,
  inactive,
  linkedRequests,
  successfulRead,
} from './completion-policy-facts.ts'
import type { Candidate, Decision } from './completion-policy-facts.ts'
import {
  checkDraft,
  currentPolicy,
  readPolicies,
  savePolicy,
} from './completion-policy-settings.ts'
import type { PullRequests } from './pull-requests.ts'
import type { ThreadExecution } from './thread-execution.ts'
import { unavailable } from './workspace-unavailable.ts'

const stale = () => new WorkspaceError({ reason: 'Busy' })

const failure = (error: unknown) => {
  if (error instanceof WorkspaceError) {
    return error
  }

  if (SqlError.isSqlError(error) && Predicate.hasProperty(error.reason.cause, 'code')) {
    const { code } = error.reason.cause

    if (code === 'SQLITE_READONLY') {
      return new WorkspaceError({ reason: 'ReadOnly' })
    }

    if (code === 'SQLITE_BUSY' || code === 'SQLITE_BUSY_SNAPSHOT') {
      return stale()
    }
  }

  return unavailable()
}

type Evaluation = {
  readonly candidate: Candidate
  readonly revision: string
  readonly policy: CompletionPolicy
  readonly now: number
  readonly preview: boolean
  readonly trustedCheckout: Effect.Success<ReturnType<typeof checkoutChecks>>
}

const applies = (candidate: Candidate, policy: CompletionPolicy, preview: boolean, now: number) =>
  inactive(candidate, policy, now) ||
  (candidate.manual && (policy.merged || (preview && policy.suggestClosed)))

const evaluationFor = (
  settings: CompletionSettings | undefined,
  proposal: CompletionPolicy | undefined,
  global: boolean,
) => {
  if (!settings || (global && settings.policy !== null)) {
    return undefined
  }

  return { policy: proposal ?? settings.policy ?? settings.inherited, revision: settings.revision }
}

const match = (
  candidate: Candidate,
  decision: Decision | undefined,
): ReadonlyArray<CompletionMatch> =>
  decision
    ? [
        {
          id: candidate.id,
          title: candidate.title ?? threadSummaryTitle(candidate.derived),
          ...decision,
        },
      ]
    : []

export const makeCompletionPolicies = (
  database: string,
  execution: ThreadExecution['Service'],
  pullRequests: PullRequests['Service'],
) => {
  const reader = threadDatabaseReader(database)
  const lifecycle = makeThreadLifecycle(database)

  const verify =
    (
      { candidate, revision, policy }: Evaluation,
      links: Effect.Success<ReturnType<typeof linkedRequests>>,
      trusted: () => boolean,
    ) =>
    (sql: SqlClient.SqlClient) =>
      Effect.gen(function* () {
        const { project, id } = candidate
        const settings = yield* currentPolicy(sql, project)
        const [current] = yield* candidates(sql, project, id)
        const observed = yield* linkedRequests(sql, id).pipe(Effect.mapError(unavailable))

        if (
          settings.revision !== revision ||
          !Equal.equals(settings.policy ?? settings.inherited, policy) ||
          !Equal.equals(current, candidate) ||
          !Equal.equals(observed, links) ||
          !quiet(execution, candidate) ||
          !trusted()
        ) {
          return yield* stale()
        }
      })

  const evaluate = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, evaluation: Evaluation) {
    const { candidate, policy, now, preview, trustedCheckout } = evaluation
    const { id, cwd, sequence, lifecycle: prior } = candidate
    const links = yield* linkedRequests(sql, id)
    const decision = yield* decide(sql, candidate, policy, links, now)

    if (decision === 'MissingMergeTime') {
      if (!preview) {
        pullRequests.requestMergeTime(id)
      }

      return hold('Merge time unavailable')
    }

    if (!decision || decision.outcome === 'Hold' || (!preview && decision.outcome === 'Suggest')) {
      return decision
    }

    if (!(yield* successfulRead(sql, candidate)) || !quiet(execution, candidate)) {
      return hold('Unseen result or pending work')
    }

    const inspect = Effect.gen(function* () {
      yield* execution.checkout.use(cwd)

      if (yield* threadRunIsLive(database, id)) {
        return hold('Active thread')
      }

      if (preview) {
        yield* checkCompletion(sql, id, candidate.readSequence, true)
      }

      const trusted = yield* trustedCheckout(
        candidate,
        links.map(({ snapshot }) => snapshot),
      )

      if (!trusted || !trusted()) {
        return hold('Checkout changes or unverified pull requests')
      }

      if (!preview && decision.outcome === 'Complete') {
        yield* lifecycle.change(
          { id, sequence, revision: prior?.revision ?? null, change: { _tag: 'Complete' } },
          { reason: decision.reason, guard: verify(evaluation, links, trusted) },
        )
      }

      return decision
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer))

    const result = yield* execution.withIdleCheckout(cwd, inspect)

    return Option.getOrElse(result, () => hold('Checkout in use'))
  })

  const scan = (draft?: CompletionDraft) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const proposed = draft && (yield* checkDraft(sql, draft))
      const policies = yield* readPolicies(sql)

      if (!policies.enabled(proposed)) {
        return []
      }

      const now = yield* Clock.currentTimeMillis
      const rows = yield* candidates(sql, draft?.project ?? null)
      const trustedCheckout = yield* checkoutChecks(pullRequests, now, rows.length)
      const matches: Array<CompletionMatch> = []

      for (const candidate of rows) {
        const target = evaluationFor(
          policies.settings(candidate.project),
          proposed,
          draft?.project === null,
        )

        if (!target || !applies(candidate, target.policy, !!draft, now)) {
          continue
        }

        const evaluation = { candidate, ...target, now, preview: !!draft, trustedCheckout }

        const result = yield* evaluate(sql, evaluation).pipe(
          Effect.orElseSucceed(() => hold('Pending work or unavailable data')),
        )

        matches.push(...match(candidate, result))
      }

      return matches
    }).pipe(Effect.provide(reader), Effect.mapError(failure))

  return {
    get: (project: string | null): Effect.Effect<CompletionSettings, WorkspaceError> =>
      Effect.flatMap(SqlClient.SqlClient, (sql) => currentPolicy(sql, project)).pipe(
        Effect.provide(reader),
        Effect.mapError(failure),
      ),
    set: (draft: CompletionDraft): Effect.Effect<CompletionSettings, WorkspaceError> =>
      Effect.flatMap(SqlClient.SqlClient, (sql) => savePolicy(sql, draft)).pipe(
        Effect.provide(threadDatabaseWriter(database)),
        Effect.mapError(failure),
      ),
    preview: (
      draft: CompletionDraft,
    ): Effect.Effect<ReadonlyArray<CompletionMatch>, WorkspaceError> => scan(draft),
    sweep: (): Effect.Effect<ReadonlyArray<ThreadId>, WorkspaceError> =>
      scan().pipe(
        Effect.map((matches) =>
          matches.filter(({ outcome }) => outcome === 'Complete').map(({ id }) => id),
        ),
        Effect.provideService(ReaderPriority, 'Maintenance'),
      ),
  }
}

import { coordinationCheck } from '@harness/agent-loop/coordination-append'
import type { InvitationAccess } from '@harness/agent-loop/run-authority'
import { Effect, Schedule } from 'effect'
import type { Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'

export { invitationRun } from '@harness/agent-loop/run-authority'

export const invitationAccess =
  (
    reader: Layer.Layer<SqlClient.SqlClient, SqlError> | undefined,
    retryBoard?: () => void,
  ): InvitationAccess =>
  (target, { origin, runId, inputId }) => {
    if (!reader || !origin.invitation) {
      return Effect.succeed(false)
    }

    const { query, params } = coordinationCheck({
      coordination: {
        source: origin.thread,
        target,
        invitation: {
          target,
          objective: origin.invitation,
          request: origin.request,
          inputId,
          runId,
        },
      },
    })

    return Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(query, params)).pipe(
      Effect.provide(reader),
      Effect.retry({ times: 3, schedule: Schedule.exponential('100 millis') }),
      Effect.tapError(() => Effect.sync(() => retryBoard?.())),
      Effect.match({ onFailure: () => false, onSuccess: (rows) => rows.length > 0 }),
    )
  }

import { eventWriter } from '@harness/agent-loop/event-writer'
import { isQueuedInput } from '@harness/agent-loop/thread-projections'
import { readInputReceiptEvents, ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import type { InputId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { ensureCaptainIdle } from './captain-work.ts'
import type { storedProjects } from './saved-projects.ts'
import { onUpdateError } from './thread-catalog-error.ts'
import type { StoredThread } from './thread-placement.ts'

type Appointment = typeof StoredThread.Type & {
  readonly replaces: ThreadId | undefined
  readonly first: Extract<ThreadEventData, { _tag: 'InputQueued' }>
}

export const storedCaptainAppointment = (
  sql: SqlClient.SqlClient,
  filename: string,
  hasProject: ReturnType<typeof storedProjects>['includes'],
) => {
  const origin = Effect.fnUntraced(function* (project: string, inputId: InputId) {
    if (!(yield* hasProject(project))) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }

    const [saved] = yield* sql<{ readonly id: ThreadId; readonly retry: number }>`
      SELECT id, captain IS NOT NULL AND COALESCE(project, cwd) = ${project} AS retry
      FROM threads WHERE origin_input = ${inputId}
      UNION ALL SELECT id, 0 FROM thread_starts WHERE origin_input = ${inputId}
      UNION ALL SELECT id, 0 FROM agent_thread_starts WHERE origin_input = ${inputId}
    `

    if (saved && !saved.retry) {
      return yield* new WorkspaceError({ reason: 'InvalidInput' })
    }

    return saved?.id
  })

  const write = eventWriter(sql)
  const prepare = ThreadStore.pipe(Effect.asVoid, Effect.provide(ThreadStore.sqlite(filename)))

  const mapError = Effect.mapError((error: unknown) =>
    error instanceof WorkspaceError ? error : onUpdateError(error),
  )

  const appoint = ({
    cwd,
    systemPrompt,
    model,
    thinking,
    speed,
    account,
    replaces,
    first,
  }: Appointment) =>
    Effect.andThen(
      prepare,
      sql.withTransaction(
        Effect.gen(function* () {
          const retry = yield* origin(cwd, first.inputId)

          if (retry !== undefined) {
            return retry
          }

          const [prior] = yield* sql<{ readonly id: ThreadId }>`
        SELECT id FROM threads WHERE COALESCE(project, cwd) = ${cwd} AND captain = 'Appointed'
      `

          if (replaces !== prior?.id) {
            return yield* new WorkspaceError({ reason: 'CaptainChanged' })
          }

          if (prior) {
            yield* ensureCaptainIdle(sql, prior.id)

            yield* sql`UPDATE threads SET captain = 'Former' WHERE id = ${prior.id}`
          }

          const id = ThreadId.make(crypto.randomUUID())

          yield* sql`
        INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed, account, origin_input, captain)
        VALUES (${id}, ${cwd}, ${systemPrompt}, ${model}, ${thinking}, ${speed}, ${account}, ${first.inputId}, 'Appointed')
      `

          yield* write(id, { _tag: 'CaptainAppointed' })

          yield* write(id, first)

          return id
        }),
      ),
    ).pipe(mapError)

  return {
    origin: (project: string, inputId: InputId) => origin(project, inputId).pipe(mapError),
    firstInputQueued: (id: ThreadId, inputId: InputId) =>
      readInputReceiptEvents(filename, id, inputId).pipe(
        Effect.map((events) => isQueuedInput(events, inputId)),
        mapError,
      ),
    appoint,
  }
}

import {
  coordinationAccessSql,
  coordinationBindings,
} from '@harness/agent-loop/coordination-append'
import { AddParticipant } from '@harness/contracts/participants'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { onFindError, ThreadCatalogError } from './thread-catalog-error.ts'
import type { storedThreadPlacement } from './thread-placement.ts'
import type { storedThreadSettings } from './thread-settings.ts'

export const migrateThreadParticipants = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`CREATE TABLE IF NOT EXISTS thread_participants (
    conversation TEXT NOT NULL,
    participant TEXT PRIMARY KEY NOT NULL,
    request_digest TEXT NOT NULL
  ) WITHOUT ROWID`

  yield* sql`CREATE INDEX IF NOT EXISTS participants_by_conversation ON thread_participants (conversation)`

  yield* sql`CREATE TABLE IF NOT EXISTS retired_participants (
    participant TEXT PRIMARY KEY NOT NULL
  ) WITHOUT ROWID`

  yield* sql`CREATE TRIGGER IF NOT EXISTS forget_thread_participants AFTER DELETE ON threads
    BEGIN
      INSERT INTO retired_participants (participant) SELECT participant FROM thread_participants
        WHERE conversation = OLD.id OR participant = OLD.id;
      DELETE FROM thread_participants WHERE conversation = OLD.id OR participant = OLD.id;
    END`
})

type Checkout = { readonly project: string; readonly cwd: string }

const valid = Schema.is(AddParticipant)

const definition = ({ title, model, thinking, speed, account }: AddParticipant) =>
  new Bun.CryptoHasher('sha256')
    .update(JSON.stringify([title, model, thinking, speed, account ?? null]))
    .digest('hex')

const participantCheckout = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { conversation: source, id }: AddParticipant,
) {
  const [thread] = yield* sql<Checkout & { readonly refusal: WorkspaceError['reason'] | null }>`
    SELECT COALESCE(project, cwd) AS project, cwd,
      CASE
        WHEN EXISTS (SELECT 1 FROM retired_participants WHERE participant = ${id}) THEN 'NotFound'
        WHEN coordinator IS NOT NULL OR side_access IS NOT NULL THEN 'WorkerThread'
        WHEN archived_at IS NOT NULL THEN 'Archived'
        WHEN read_only IS NOT 0 THEN 'ReadOnly'
        WHEN EXISTS (SELECT 1 FROM thread_starts WHERE id = ${source}) THEN 'Busy'
      END AS refusal
    FROM threads WHERE id = ${source}
  `

  if (!thread || thread.refusal) {
    return yield* new WorkspaceError({ reason: thread?.refusal ?? 'NotFound' })
  }

  const allowed = yield* sql.unsafe(
    coordinationAccessSql,
    coordinationBindings({ coordination: { source } }),
  )

  if (!allowed.length) {
    return yield* new WorkspaceError({ reason: 'Unauthorized' })
  }

  return { project: thread.project, cwd: thread.cwd }
})

export const storedThreadParticipants = (
  sql: SqlClient.SqlClient,
  create: ReturnType<typeof storedThreadPlacement>,
  hasEvents: ReturnType<typeof storedThreadSettings>['hasEvents'],
) => {
  const check = Effect.fnUntraced(function* (request: AddParticipant) {
    if (!valid(request)) {
      return yield* new WorkspaceError({ reason: 'InvalidInput' })
    }

    const { id, conversation } = request
    const checkout = yield* participantCheckout(sql, request)

    const [saved] = yield* sql<{ readonly conversation: string; readonly digest: string }>`
      SELECT conversation, request_digest AS digest FROM thread_participants WHERE participant = ${id}
    `

    if (saved) {
      return saved.conversation === conversation && saved.digest === definition(request)
        ? ({ _tag: 'Saved' } as const)
        : yield* new WorkspaceError({ reason: 'InvalidInput' })
    }

    const history = (yield* hasEvents)
      ? sql`EXISTS (SELECT 1 FROM thread_events WHERE thread_id = ${id})`
      : sql`0`

    const occupied = yield* sql`
      SELECT 1 WHERE EXISTS (SELECT 1 FROM threads WHERE id = ${id} OR inherited_from = ${id})
        OR EXISTS (SELECT 1 FROM thread_starts WHERE id = ${id})
        OR EXISTS (SELECT 1 FROM agent_thread_starts WHERE id = ${id})
        OR EXISTS (SELECT 1 FROM automatic_branches WHERE owner = ${id})
        OR ${history}
    `

    if (occupied.length) {
      return yield* new WorkspaceError({ reason: 'InvalidInput' })
    }

    return { _tag: 'New', ...checkout } as const
  })

  const place = Effect.fnUntraced(
    function* (request: AddParticipant, placed: Checkout & { readonly systemPrompt: string }) {
      const current = yield* check(request)

      if (current._tag === 'Saved') {
        return false
      }

      if (current.project !== placed.project || current.cwd !== placed.cwd) {
        return yield* new WorkspaceError({ reason: 'InvalidSettings' })
      }

      const { id, conversation, title, model, thinking, speed, account } = request
      const { cwd, project, systemPrompt } = placed

      yield* create({
        startId: id,
        cwd,
        project: project === cwd ? undefined : project,
        systemPrompt,
        title,
        model,
        thinking,
        speed,
        account,
      })

      if (project !== cwd) {
        yield* sql`
          UPDATE threads SET (shared_branch_owner, shared_branch_token) = (
            SELECT b.owner, b.token FROM automatic_branches b
            JOIN threads source ON source.id = ${conversation}
            WHERE b.path = ${cwd} AND b.project = ${project}
              AND (b.owner = source.id OR
                (b.owner, b.token) = (source.shared_branch_owner, source.shared_branch_token))
          ) WHERE id = ${id}
        `
      }

      yield* sql`INSERT INTO thread_participants (conversation, participant, request_digest)
        VALUES (${conversation}, ${id}, ${definition(request)})`

      return true
    },
    sql.withTransaction,
    Effect.mapError((cause) => new ThreadCatalogError({ operation: 'create', cause })),
  )

  return {
    prepare: (request: AddParticipant) =>
      check(request).pipe(sql.withTransaction, Effect.mapError(onFindError)),
    place,
  }
}

import {
  coordinationAccessSql,
  coordinationBindings,
} from '@harness/agent-loop/coordination-append'
import type { ThreadId } from '@harness/contracts/ids'
import { AddParticipant } from '@harness/contracts/participants'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import type { BranchOwnership } from './thread-branches.ts'
import { onFindError, ThreadCatalogError } from './thread-catalog-error.ts'
import type { storedThreadPlacement } from './thread-placement.ts'
import type { storedThreadSettings } from './thread-settings.ts'

const migrateCreationKeys = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  table: 'thread_participants' | 'retired_participants',
  hasRegistry: boolean,
) {
  const [keyed] = yield* sql`
    SELECT 1 FROM pragma_table_info(${table}) WHERE name = 'creation_key'
  `

  if (!keyed) {
    yield* sql`ALTER TABLE ${sql(table)} ADD COLUMN creation_key TEXT`
  }

  if (hasRegistry) {
    yield* sql`
      UPDATE ${sql(table)} AS target SET creation_key = c.creation_key
      FROM participant_creations c WHERE c.participant = target.participant
        AND target.creation_key IS NULL AND c.creation_key <> c.participant
    `
  } else if (keyed) {
    yield* sql`INSERT INTO participant_creations (creation_key, participant)
      SELECT creation_key, participant FROM ${sql(table)} WHERE creation_key IS NOT NULL`
  } else {
    yield* sql`INSERT INTO participant_creations (creation_key, participant)
      SELECT participant, participant FROM ${sql(table)}`
  }

  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS ${sql(table + '_by_creation')}
    ON ${sql(table)} (creation_key)`
})

export const migrateThreadParticipants = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`CREATE TABLE IF NOT EXISTS thread_participants (
    conversation TEXT NOT NULL,
    participant TEXT PRIMARY KEY NOT NULL,
    request_digest TEXT NOT NULL,
    creation_key TEXT
  ) WITHOUT ROWID`

  yield* sql`CREATE INDEX IF NOT EXISTS participants_by_conversation ON thread_participants (conversation)`

  yield* sql`CREATE TABLE IF NOT EXISTS retired_participants (
    participant TEXT PRIMARY KEY NOT NULL,
    creation_key TEXT
  ) WITHOUT ROWID`

  const [creations] = yield* sql`
    SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'participant_creations'
  `

  yield* sql`CREATE TABLE IF NOT EXISTS participant_creations (
    creation_key TEXT PRIMARY KEY NOT NULL,
    participant TEXT NOT NULL UNIQUE
  ) WITHOUT ROWID`

  yield* migrateCreationKeys(sql, 'thread_participants', creations !== undefined)

  yield* migrateCreationKeys(sql, 'retired_participants', creations !== undefined)

  yield* sql`DROP TRIGGER IF EXISTS forget_thread_participants`

  yield* sql`CREATE TRIGGER forget_thread_participants AFTER DELETE ON threads
    BEGIN
      INSERT INTO retired_participants (participant, creation_key)
        SELECT participant, creation_key FROM thread_participants
        WHERE conversation = OLD.id OR participant = OLD.id;
      DELETE FROM thread_participants WHERE conversation = OLD.id OR participant = OLD.id;
    END`
})

type Checkout = { readonly project: string; readonly cwd: string }

type Placement = Checkout & {
  readonly systemPrompt: string
  readonly allocation?: BranchOwnership | undefined
}

const valid = Schema.is(AddParticipant)

const definition = ({ title, model, thinking, speed, account }: AddParticipant) =>
  new Bun.CryptoHasher('sha256')
    .update(JSON.stringify([title, model, thinking, speed, account ?? null]))
    .digest('hex')

const participantCheckout = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { conversation: source, id: key }: AddParticipant,
) {
  const [thread] = yield* sql<Checkout & { readonly refusal: WorkspaceError['reason'] | null }>`
    SELECT COALESCE(project, cwd) AS project, cwd,
      CASE
        WHEN EXISTS (SELECT 1 FROM retired_participants WHERE participant = ${key}) THEN 'NotFound'
        WHEN EXISTS (SELECT 1 FROM thread_participants WHERE creation_key IS NULL)
          OR EXISTS (SELECT 1 FROM retired_participants WHERE creation_key IS NULL) THEN 'Unavailable'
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

const savedParticipant = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  request: AddParticipant,
) {
  const [saved, duplicate] = yield* sql<{
    readonly id: ThreadId
    readonly conversation: string | null
    readonly digest: string | null
    readonly available: number
  }>`
    SELECT c.participant AS id, link.conversation, link.request_digest AS digest,
      (EXISTS (SELECT 1 FROM threads WHERE id = link.conversation)
        AND EXISTS (SELECT 1 FROM threads WHERE id = c.participant)
        AND NOT EXISTS (SELECT 1 FROM retired_participants WHERE participant = c.participant)) AS available
    FROM (
      SELECT participant FROM participant_creations WHERE creation_key = ${request.id}
      UNION SELECT participant FROM thread_participants WHERE creation_key = ${request.id}
      UNION SELECT participant FROM retired_participants WHERE creation_key = ${request.id}
    ) c
    LEFT JOIN thread_participants link ON link.participant = c.participant
      AND (link.creation_key IS NULL OR link.creation_key = ${request.id})
  `

  if (!saved) {
    return undefined
  }

  if (duplicate || !saved.available) {
    return yield* new WorkspaceError({ reason: 'NotFound' })
  }

  if (saved.conversation !== request.conversation || saved.digest !== definition(request)) {
    return yield* new WorkspaceError({ reason: 'InvalidInput' })
  }

  return saved.id
})

const shareCheckout = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  conversation: ThreadId,
  placed: Placement,
) {
  const { cwd, project, allocation } = placed

  if ('allocation' in placed && allocation === undefined) {
    return
  }

  const verified = allocation
    ? sql`b.owner = ${allocation.owner} AND b.token = ${allocation.token}
        AND b.path = ${allocation.path} AND b.project = ${allocation.project}
        AND b.branch = ${allocation.branch} AND b.head = ${allocation.head}`
    : sql`b.owner = source.id OR
        (b.owner, b.token) = (source.shared_branch_owner, source.shared_branch_token)`

  const shared = yield* sql`
    UPDATE threads SET shared_branch_owner = b.owner, shared_branch_token = b.token
    FROM automatic_branches b JOIN threads source ON source.id = ${conversation}
    WHERE threads.id = ${id} AND b.path = ${cwd} AND b.project = ${project} AND (${verified})
    RETURNING id
  `

  if (allocation && !shared.length) {
    return yield* new WorkspaceError({ reason: 'WorktreeConflict' })
  }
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

    const saved = yield* savedParticipant(sql, request)

    if (saved) {
      return { _tag: 'Saved', id: saved } as const
    }

    const { id: key } = request
    const checkout = yield* participantCheckout(sql, request)

    const history = (yield* hasEvents)
      ? sql`EXISTS (SELECT 1 FROM thread_events WHERE thread_id = ${key})`
      : sql`0`

    const occupied = yield* sql`
      SELECT 1 WHERE EXISTS (SELECT 1 FROM threads WHERE id = ${key} OR inherited_from = ${key})
        OR EXISTS (SELECT 1 FROM thread_starts WHERE id = ${key})
        OR EXISTS (SELECT 1 FROM agent_thread_starts WHERE id = ${key})
        OR EXISTS (SELECT 1 FROM automatic_branches WHERE owner = ${key})
        OR ${history}
    `

    if (occupied.length) {
      return yield* new WorkspaceError({ reason: 'InvalidInput' })
    }

    return { _tag: 'New', ...checkout } as const
  })

  const place = Effect.fnUntraced(
    function* (request: AddParticipant, placed: Placement) {
      const current = yield* check(request)

      if (current._tag === 'Saved') {
        return { id: current.id, created: false }
      }

      if (current.project !== placed.project || current.cwd !== placed.cwd) {
        return yield* new WorkspaceError({ reason: 'InvalidSettings' })
      }

      const { conversation, title, model, thinking, speed, account } = request
      const { cwd, project, systemPrompt } = placed

      const id = yield* create({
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
        yield* shareCheckout(sql, id, conversation, placed)
      }

      yield* sql`INSERT INTO participant_creations (creation_key, participant)
        VALUES (${request.id}, ${id})`

      yield* sql`INSERT INTO thread_participants (conversation, participant, request_digest, creation_key)
        VALUES (${conversation}, ${id}, ${definition(request)}, ${request.id})`

      return { id, created: true }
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

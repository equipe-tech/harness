import { GitHubRemote } from '@harness/contracts/github-links'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { CreateThread, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, Option, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import { SqlSchema } from 'effect/sql'

import { makeCoordination } from './coordination.ts'
import { placementGroup } from './group-members.ts'
import type { storedProjects } from './saved-projects.ts'
import { onFindError, onUpdateError } from './thread-catalog-error.ts'

const Start = Schema.Struct({ id: ThreadId, request: Schema.fromJsonString(CreateThread) })
const sameRequest = Schema.toEquivalence(CreateThread)
const encodeRequest = Schema.encodeEffect(Start.fields.request)

const requestDigest = (request: CreateThread) =>
  Effect.map(encodeRequest(request), (encoded) =>
    new Bun.CryptoHasher('sha256').update(encoded).digest('hex'),
  )

export const storedThreadStarts = (
  sql: SqlClient.SqlClient,
  hasProject: ReturnType<typeof storedProjects>['includes'],
  filename: string,
) => {
  const PendingStart = Schema.Struct({
    ...Start.fields,
    failure: Schema.NullOr(WorkspaceError.fields.reason),
  })

  const find = SqlSchema.findOneOption({
    Request: InputId,
    Result: PendingStart,
    execute: (origin) =>
      sql`SELECT id, request, failure FROM thread_starts WHERE origin_input = ${origin}`,
  })

  const unfinished = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Start,
    execute: () =>
      sql`SELECT id, request FROM thread_starts WHERE failure IS NULL ORDER BY started_at`,
  })

  const remote = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: Schema.Struct({
      ...GitHubRemote.fields,
      allocation: Schema.String.check(Schema.isUUID(4)),
      head: Schema.NullOr(Schema.NonEmptyString),
    }),
    execute: (id) => sql`
      SELECT owner, name, allocation, head FROM remote_thread_starts WHERE id = ${id}
    `,
  })

  const bindRemote = Effect.fnUntraced(function* (
    id: ThreadId,
    request: CreateThread,
    allocation?: string,
  ) {
    if (request.remoteProject) {
      const { owner, name } = request.remoteProject
      const digest = yield* requestDigest(request)

      yield* sql`
        INSERT INTO remote_thread_starts (id, origin_input, request_digest, owner, name, allocation)
        VALUES (${id}, ${request.inputId}, ${digest}, ${owner}, ${name}, ${allocation ?? crypto.randomUUID()})
      `
    }
  })

  const releasablePins = SqlSchema.findAll({
    Request: Schema.UndefinedOr(ThreadId),
    Result: Schema.Struct({
      id: ThreadId,
      project: Schema.NonEmptyString,
      head: Schema.NullOr(Schema.NonEmptyString),
      allocation: Schema.String.check(Schema.isUUID(4)),
    }),
    execute: (id) => sql`
      SELECT r.id, p.project, r.head, r.allocation
      FROM remote_start_pins p JOIN remote_thread_starts r ON r.id = p.id
      WHERE ${id ? sql`p.id = ${id}` : sql`1`} AND (
        EXISTS (SELECT 1 FROM threads WHERE id = r.id)
        OR (NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = r.id)
          AND NOT EXISTS (SELECT 1 FROM agent_thread_starts WHERE id = r.id AND request_digest IS NOT NULL))
      )
    `,
  })

  const committedAllocations = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({
      id: ThreadId,
      cwd: Schema.NonEmptyString,
      project: Schema.NullOr(Schema.NonEmptyString),
      allocation: Schema.NonEmptyString,
    }),
    execute: () => sql`
      SELECT s.id, t.cwd, t.project, s.allocation
      FROM agent_thread_starts s JOIN threads t ON t.id = s.id
      WHERE s.allocation IS NOT NULL AND s.request_digest IS NULL
    `,
  })

  const clientOrigin = Effect.fnUntraced(function* (request: CreateThread) {
    const { inputId: origin, project, group } = request
    const digest = request.remoteProject ? yield* requestDigest(request) : null

    const [row] = yield* sql<
      | { readonly _tag: 'Conflict'; readonly id: ThreadId }
      | { readonly _tag: 'Saved'; readonly id: ThreadId }
    >`
      WITH remote AS (SELECT id, request_digest FROM remote_thread_starts WHERE origin_input = ${origin})
      SELECT 'Conflict' AS _tag, id FROM agent_thread_starts WHERE origin_input = ${origin}
      UNION ALL SELECT 'Conflict', id FROM remote
        WHERE request_digest IS NOT ${digest}
          OR (NOT EXISTS (SELECT 1 FROM threads WHERE id = remote.id)
            AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = remote.id))
      UNION ALL SELECT CASE
        WHEN origin_group IS NOT ${group ?? null}
          OR (${digest} IS NULL AND origin_group IS NOT NULL AND COALESCE(project, cwd) <> ${project})
          OR (SELECT request_digest FROM remote WHERE id = threads.id) IS NOT ${digest}
        THEN 'Conflict' ELSE 'Saved' END, id FROM threads
      WHERE origin_input = ${origin}
    `

    return row
  }, Effect.mapError(onFindError))

  const checkGroup = ({ project, group }: CreateThread, member?: ThreadId) =>
    group === undefined
      ? Effect.void
      : placementGroup(sql, project, group, member).pipe(Effect.asVoid)

  const AgentReservation = Schema.Struct({
    id: ThreadId,
    origin: InputId,
    allocation: Schema.NullOr(Schema.String.check(Schema.isUUID(4))),
    digest: Schema.NullOr(Schema.NonEmptyString),
    placed: Schema.BooleanFromBit,
    remote: Schema.NullOr(Schema.NonEmptyString),
  })

  const agent = SqlSchema.findOneOption({
    Request: Schema.Struct({ id: ThreadId, origin: InputId }),
    Result: AgentReservation,
    execute: ({ id, origin }) => sql`
      SELECT id, origin_input AS origin, allocation, request_digest AS digest,
        (SELECT request_digest FROM remote_thread_starts WHERE id = ${id}) AS remote,
        EXISTS (SELECT 1 FROM threads WHERE id = ${id} AND origin_input = ${origin} AND coordinator IS NULL) AS placed
      FROM agent_thread_starts
      WHERE id = ${id} OR origin_input = ${origin}
    `,
  })

  const recoverAgent = (
    previous: typeof AgentReservation.Type,
    id: ThreadId,
    request: CreateThread,
    digest: string,
  ) => {
    if (
      previous.id !== id ||
      previous.origin !== request.inputId ||
      previous.remote !== (request.remoteProject ? digest : null)
    ) {
      return { _tag: 'Conflict' } as const
    }

    if (previous.digest === null) {
      return previous.placed
        ? ({ _tag: 'Saved', allocation: previous.allocation } as const)
        : ({ _tag: 'NotFound' } as const)
    }

    if (previous.digest !== digest || previous.allocation === null) {
      return { _tag: 'Conflict' } as const
    }

    return { _tag: 'Recover', allocation: previous.allocation } as const
  }

  const reserveAgent = Effect.fnUntraced(
    function* (id: ThreadId, request: CreateThread) {
      const origin = request.inputId
      const previous = Option.getOrUndefined(yield* agent({ id, origin }))

      const digest = yield* requestDigest(request)

      if (previous) {
        return recoverAgent(previous, id, request, digest)
      }

      const occupied = yield* sql`
        SELECT 1 FROM thread_starts WHERE id = ${id} OR origin_input = ${origin}
        UNION ALL SELECT 1 FROM threads WHERE id = ${id} OR origin_input = ${origin}
        UNION ALL SELECT 1 FROM remote_thread_starts WHERE id = ${id} OR origin_input = ${origin}
      `

      if (occupied.length) {
        return { _tag: 'Conflict' } as const
      }

      if (!(yield* hasProject(request.project))) {
        return { _tag: 'NotFound' } as const
      }

      const allocation = crypto.randomUUID()

      yield* sql`
        INSERT INTO agent_thread_starts (id, origin_input, allocation, request_digest)
        VALUES (${id}, ${origin}, ${allocation}, ${digest})
      `

      yield* bindRemote(id, request, allocation)

      return { _tag: 'Start', allocation } as const
    },
    sql.withTransaction,
    Effect.mapError(onUpdateError),
  )

  const remoteOrigin = Effect.fnUntraced(function* (request: CreateThread) {
    const digest = yield* requestDigest(request)

    const [match] = yield* sql<{ readonly id: ThreadId }>`
      SELECT r.id FROM remote_thread_starts r
      WHERE r.origin_input = ${request.inputId} AND r.request_digest = ${digest}
        AND (EXISTS (SELECT 1 FROM threads WHERE id = r.id AND origin_input = r.origin_input)
          OR EXISTS (SELECT 1 FROM thread_starts WHERE id = r.id AND origin_input = r.origin_input))
    `

    return match?.id
  })

  const resume = Effect.fnUntraced(function* (
    request: CreateThread,
    existing: typeof PendingStart.Type,
  ) {
    const { id, failure } = existing

    if (!sameRequest(existing.request, request)) {
      return { _tag: 'Conflict' as const, id }
    }

    if (failure === null) {
      return { _tag: 'Pending' as const, id }
    }

    if (request.group !== undefined) {
      const placed = yield* clientOrigin(request)

      if (placed?._tag === 'Conflict') {
        return placed
      }

      yield* checkGroup(request, placed?.id)
    }

    yield* sql`UPDATE thread_starts SET failure = NULL, revision = revision + 1 WHERE id = ${id}`

    return { _tag: 'Start' as const, id }
  })

  const reserve = Effect.fnUntraced(
    function* (request: CreateThread, retryOnly = false) {
      const existing = Option.getOrUndefined(yield* find(request.inputId))

      if (retryOnly && (!existing?.failure || (yield* remoteOrigin(request)) !== existing.id)) {
        return yield* new WorkspaceError({ reason: 'Unauthorized' })
      }

      if (existing) {
        return yield* resume(request, existing)
      }

      const saved = yield* clientOrigin(request)

      if (saved) {
        return saved
      }

      if (!(yield* hasProject(request.project))) {
        return { _tag: 'NotFound' as const }
      }

      yield* checkGroup(request)

      const id = ThreadId.make(crypto.randomUUID())
      const at = yield* Clock.currentTimeMillis

      yield* sql`
        INSERT INTO thread_starts (id, origin_input, request, started_at)
        VALUES (${id}, ${request.inputId}, ${JSON.stringify(request)}, ${at})
      `

      yield* bindRemote(id, request)

      return { _tag: 'Start' as const, id }
    },
    sql.withTransaction,
    Effect.mapError(onUpdateError),
  )

  return {
    reserve,
    reserveAgent,
    remoteOrigin: (request: CreateThread) =>
      remoteOrigin(request).pipe(Effect.mapError(onFindError)),
    remote: (id: ThreadId) => remote(id).pipe(Effect.mapError(onFindError)),
    retainPin: (id: ThreadId, project: string) =>
      sql`INSERT INTO remote_start_pins (id, project) VALUES (${id}, ${project})
        ON CONFLICT (id) DO NOTHING`.pipe(Effect.asVoid, Effect.mapError(onUpdateError)),
    releasablePins: (id?: ThreadId) => releasablePins(id).pipe(Effect.mapError(onFindError)),
    forgetPin: (id: ThreadId) =>
      sql`DELETE FROM remote_start_pins WHERE id = ${id}`.pipe(
        Effect.asVoid,
        Effect.mapError(onUpdateError),
      ),
    pinHead: (id: ThreadId, origin: InputId, head: string) =>
      sql<{ readonly head: string }>`
        UPDATE remote_thread_starts SET head = COALESCE(head, ${head})
        WHERE id = ${id} AND origin_input = ${origin} RETURNING head
      `.pipe(
        Effect.flatMap((rows) => Effect.fromOption(Option.fromNullishOr(rows[0]?.head))),
        Effect.mapError(onUpdateError),
      ),
    access: makeCoordination(filename).access,
    committedAllocations: committedAllocations(undefined).pipe(Effect.mapError(onFindError)),
    openAllocation: (id: ThreadId, origin: InputId) =>
      agent({ id, origin }).pipe(
        Effect.map(
          Option.flatMap(({ allocation, placed }) =>
            placed ? Option.none() : Option.fromNullOr(allocation),
          ),
        ),
        Effect.mapError(onFindError),
      ),
    finishAllocation: (id: ThreadId, allocation: string) =>
      sql`UPDATE agent_thread_starts SET allocation = NULL
          WHERE id = ${id} AND allocation = ${allocation} AND request_digest IS NULL`.pipe(
        Effect.asVoid,
        Effect.mapError(onUpdateError),
      ),
    clientOrigin,
    checkGroup: (request: CreateThread, member?: ThreadId) =>
      checkGroup(request, member).pipe(Effect.mapError(onFindError)),
    sameRequest,
    unfinished: unfinished(undefined).pipe(Effect.mapError(onFindError)),
    settle: (id: ThreadId, failure: WorkspaceError['reason'] | null) =>
      (failure === null
        ? sql`DELETE FROM thread_starts WHERE id = ${id}`
        : sql`UPDATE thread_starts SET failure = ${failure} WHERE id = ${id}`
      ).pipe(Effect.asVoid, Effect.mapError(onUpdateError)),
    includes: (id: ThreadId) =>
      sql`SELECT 1 FROM thread_starts WHERE id = ${id}`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(onFindError),
      ),
    hasOrigin: (origin: InputId) =>
      find(origin).pipe(Effect.map(Option.isSome), Effect.mapError(onFindError)),
  }
}

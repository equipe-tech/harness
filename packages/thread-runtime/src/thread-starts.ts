import { InputId, ThreadId } from '@harness/contracts/ids'
import { CreateThread, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, Option, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import { SqlSchema } from 'effect/sql'

import { admitPeer, findAgentStart, savedPlacement } from './agent-starts.ts'
import type { PeerAdmission } from './agent-starts.ts'
import { requireUnprotectedGroup } from './board-admission.ts'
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
  const find = SqlSchema.findOneOption({
    Request: InputId,
    Result: Schema.Struct({
      ...Start.fields,
      failure: Schema.NullOr(WorkspaceError.fields.reason),
    }),
    execute: (origin) =>
      sql`SELECT id, request, failure FROM thread_starts WHERE origin_input = ${origin}`,
  })

  const unfinished = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Start,
    execute: () =>
      sql`SELECT id, request FROM thread_starts WHERE failure IS NULL ORDER BY started_at`,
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

  const clientOrigin = ({ inputId: origin, project, group }: CreateThread) =>
    sql<
      | { readonly _tag: 'Conflict'; readonly id: ThreadId }
      | { readonly _tag: 'Saved'; readonly id: ThreadId }
    >`
      WITH agent AS (SELECT id FROM agent_thread_starts WHERE origin_input = ${origin})
      SELECT 'Conflict' AS _tag, id FROM agent
      UNION ALL SELECT CASE
        WHEN origin_group IS NOT ${group ?? null}
          OR (origin_group IS NOT NULL AND COALESCE(project, cwd) <> ${project})
        THEN 'Conflict' ELSE 'Saved' END, id FROM threads
      WHERE origin_input = ${origin} AND NOT EXISTS (SELECT 1 FROM agent)
    `.pipe(
      Effect.map(([row]) => row),
      Effect.mapError(onFindError),
    )

  const checkGroup = ({ project, group }: CreateThread, member?: ThreadId) =>
    group === undefined
      ? Effect.void
      : placementGroup(sql, project, group, member).pipe(Effect.asVoid)

  const agent = findAgentStart(sql)

  const checkAgentGroup = Effect.fnUntraced(function* (
    request: CreateThread,
    source: ThreadId,
    admission?: PeerAdmission,
  ) {
    if (admission) {
      const { grant } = yield* admitPeer(
        sql,
        request.project,
        request.group,
        source,
        admission,
        'Check',
      )

      return grant
    }

    yield* request.group === undefined
      ? requireUnprotectedGroup(sql, { thread: source })
      : checkGroup(request)
  })

  const reserveAgent = Effect.fnUntraced(
    function* (id: ThreadId, request: CreateThread, source: ThreadId, admission?: PeerAdmission) {
      const origin = request.inputId
      const previous = Option.getOrUndefined(yield* agent({ id, origin }))

      const digest = yield* requestDigest(request)

      if (previous) {
        if (previous.id !== id || previous.origin !== origin) {
          return { _tag: 'Conflict' } as const
        }

        if (previous.digest === null) {
          return savedPlacement(previous, source, id, origin)
            ? ({ _tag: 'Saved', allocation: previous.allocation } as const)
            : ({ _tag: 'NotFound' } as const)
        }

        if (previous.digest !== digest || previous.allocation === null) {
          return { _tag: 'Conflict' } as const
        }

        return { _tag: 'Recover', allocation: previous.allocation } as const
      }

      const occupied = yield* sql`
        SELECT 1 FROM thread_starts WHERE id = ${id} OR origin_input = ${origin}
        UNION ALL SELECT 1 FROM threads WHERE id = ${id} OR origin_input = ${origin}
      `

      if (occupied.length) {
        return { _tag: 'Conflict' } as const
      }

      if (!(yield* hasProject(request.project))) {
        return { _tag: 'NotFound' } as const
      }

      yield* checkAgentGroup(request, source, admission)

      const allocation = crypto.randomUUID()

      yield* sql`
        INSERT INTO agent_thread_starts (id, origin_input, allocation, request_digest)
        VALUES (${id}, ${origin}, ${allocation}, ${digest})
      `

      return { _tag: 'Start', allocation } as const
    },
    sql.withTransaction,
    Effect.mapError(onUpdateError),
  )

  const reserve = Effect.fnUntraced(
    function* (request: CreateThread) {
      const existing = yield* find(request.inputId)

      if (Option.isSome(existing)) {
        const { id, failure } = existing.value

        if (!sameRequest(existing.value.request, request)) {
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

      return { _tag: 'Start' as const, id }
    },
    sql.withTransaction,
    Effect.mapError(onUpdateError),
  )

  return {
    reserve,
    reserveAgent,
    access: makeCoordination(filename).access,
    committedAllocations: committedAllocations(undefined).pipe(Effect.mapError(onFindError)),
    openAllocation: Effect.fnUntraced(function* (
      id: ThreadId,
      origin: InputId,
      request?: CreateThread,
    ) {
      const start = Option.getOrUndefined(yield* agent({ id, origin }))

      if (!start || start.id !== id || start.origin !== origin || start.digest === null) {
        return Option.none<string>()
      }

      if (request && start.digest !== (yield* requestDigest(request))) {
        return Option.none<string>()
      }

      return Option.fromNullOr(start.allocation)
    }, Effect.mapError(onFindError)),
    finishAllocation: (id: ThreadId, allocation: string) =>
      sql`UPDATE agent_thread_starts SET allocation = NULL
          WHERE id = ${id} AND allocation = ${allocation} AND request_digest IS NULL`.pipe(
        Effect.asVoid,
        Effect.mapError(onUpdateError),
      ),
    clientOrigin,
    checkAgentGroup: (request: CreateThread, source: ThreadId, admission?: PeerAdmission) => {
      const check = checkAgentGroup(request, source, admission)

      return (admission ? sql.withTransaction(check) : check).pipe(Effect.mapError(onFindError))
    },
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

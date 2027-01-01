import type { SavedWait } from '@harness/agent-loop/background-waits'
import {
  GroupThreads,
  ListThreads,
  OrganizeThread,
  ThreadStatus,
} from '@harness/agent-loop/coordination-tools'
import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { followRequest, isInvitation } from '@harness/agent-loop/thread-requests'
import type { HeldRequest, RequestOutcome } from '@harness/agent-loop/thread-requests'
import type { projectThreadStatus } from '@harness/agent-loop/thread-status'
import { deliverySettlement } from '@harness/agent-loop/thread-store'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { requestFailureText } from '@harness/contracts/request-failure'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { makeThreadLifecycle } from '@harness/thread-runtime/thread-lifecycle'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Data, Effect, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'

import { invitationPeers, readProgress } from './coordination-progress.ts'
import { heldWaits, waitNames } from './request-progress.ts'
import type { ThreadArchive } from './thread-archive.ts'
import type { ThreadChanges } from './thread-changes.ts'
import type { ThreadOrganization } from './thread-organization.ts'
import { toEvent } from './workspace-snapshot.ts'
import { EventRow } from './workspace-thread-rows.ts'

const strict = { onExcessProperty: 'error' } as const

const listInput = Schema.decodeUnknownEffect(ListThreads, strict)
const statusInput = Schema.decodeUnknownEffect(ThreadStatus, strict)
const groupInput = Schema.decodeUnknownEffect(GroupThreads, strict)
const organizeInput = Schema.decodeUnknownEffect(OrganizeThread, strict)

const unavailable = () =>
  new ToolFailure({ message: 'Thread operation unavailable or not permitted.' })

type Coordination = ReturnType<typeof makeCoordination>

class DirectoryChanged extends Data.TaggedError('DirectoryChanged') {}

type Entry = Effect.Success<ReturnType<Coordination['directory']>>[number]

const limit = 100

const search = (entry: Entry, query: string) =>
  [entry.id, entry.location, entry.title, entry.group?.id, entry.group?.name].some((field) =>
    field?.toLowerCase().includes(query),
  )

const select = Effect.fnUntraced(function* (
  entries: ReadonlyArray<Entry>,
  name: string,
  args: Schema.Json,
) {
  if (name === 'threads') {
    const input = yield* listInput(args)
    const query = input.query?.trim().toLowerCase()

    const count = Math.min(limit, input.limit ?? limit)

    const matches = entries.filter(
      (entry) =>
        (!query || search(entry, query)) &&
        (input.lifecycle === undefined || entry.observed.lifecycle === input.lifecycle) &&
        (input.group === undefined || (entry.group?.id ?? null) === input.group),
    )

    return {
      selected: input.status ? matches : matches.slice(0, count),
      missing: new Array<ThreadId>(),
      status: input.status,
      count,
    }
  }

  const { threads } = yield* statusInput(args)
  const ids = new Set(threads)
  const selected = entries.filter((entry) => ids.has(entry.id))

  if (ids.size > limit) {
    return yield* unavailable()
  }

  selected.forEach(({ id }) => ids.delete(id))

  return { selected, missing: Array.from(ids), status: undefined, count: limit }
})

const decodeSent = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ ...EventRow.fields, creates: Schema.BooleanFromBit })),
)

type Sent = {
  readonly creates: boolean
  readonly statusOnly: boolean
  closed?: RequestOutcome
}

const sentRequests = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  targets: ReadonlyArray<ThreadId>,
) {
  const sent = new Map<ThreadId, Map<InputId, Sent>>()
  const byRequest = new Map<InputId, Sent>()

  const rows = yield* sql`
    SELECT sequence, recorded_at AS recordedAt,
      json_set(json_remove(payload, '$.create'), '$.text', '') AS data,
      json_type(payload, '$.create') IS NOT NULL AS creates
    FROM thread_events INDEXED BY thread_events_requests WHERE thread_id = ${source}
      AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'ThreadRequested' END
      AND json_extract(payload, '$.target') IN ${sql.in(targets)}
    UNION ALL
    SELECT sequence, recorded_at AS recordedAt, json_remove(payload, '$.answer') AS data,
      0 AS creates
    FROM thread_events INDEXED BY thread_events_delivery_settled_case
    WHERE thread_id = ${source} AND ${deliverySettlement(sql)}
      AND json_extract(payload, '$._tag') = 'ThreadRequestClosed'
    ORDER BY sequence
  `

  for (const { creates, ...row } of yield* decodeSent(rows)) {
    const event = toEvent(row)

    if (event._tag === 'ThreadRequested') {
      const item = { creates, statusOnly: isInvitation(event) }

      sent.getOrInsertComputed(event.target, () => new Map()).set(event.request, item)

      byRequest.set(event.request, item)
    } else if (event._tag === 'ThreadRequestClosed') {
      const item = byRequest.get(event.request)

      if (item) {
        item.closed ??= event
      }
    }
  }

  return sent
})

const liveStatus = (live: ReturnType<typeof projectThreadStatus>, runId: RunId) =>
  live.runId === runId ? live.status.toLowerCase() : 'unavailable'

const heldStatus = (state: HeldRequest, held: ReadonlyArray<SavedWait>, statusOnly: boolean) => {
  if (held.length === 0) {
    return { status: 'cancelled' }
  }

  return statusOnly || state.statusOnly
    ? { status: 'running' }
    : { status: 'running', waitingFor: waitNames(held) }
}

const undeliveredStatus = (statusOnly: boolean) => (statusOnly ? 'saved' : 'queued')

const sentProgress = (
  { closed, statusOnly }: Sent,
  input: InputId | undefined,
  events: ReadonlyArray<ThreadEvent>,
  live: ReturnType<typeof projectThreadStatus>,
  waits: ReadonlyArray<SavedWait>,
) => {
  if (closed) {
    return { status: closed.status }
  }

  if (input === undefined) {
    return { status: undeliveredStatus(statusOnly) }
  }

  const state = followRequest(input, events)

  switch (state._tag) {
    case 'Queued':
      return { status: 'queued' }
    case 'ThreadRequestClosed':
      return { status: state.status }
    case 'Held':
      return heldStatus(state, heldWaits(state, waits, events), statusOnly)
    case 'Running':
      return { status: state.asking ? 'waiting' : liveStatus(live, state.runId) }
  }
}

const failureOf = ({ closed, statusOnly }: Sent) =>
  closed?.reason && { reason: statusOnly ? closed.reason : requestFailureText(closed.reason) }

const requests = (
  events: ReadonlyArray<ThreadEvent>,
  live: ReturnType<typeof projectThreadStatus>,
  sent: ReadonlyMap<InputId, Sent>,
  waits: ReadonlyArray<SavedWait>,
) => {
  const deliveries = new Map<InputId, InputId>()

  for (const event of events) {
    if (event._tag === 'InputQueued' && event.origin?.kind === 'Request') {
      deliveries.getOrInsert(event.origin.request, event.inputId)
    }
  }

  return Array.from(sent)
    .slice(-limit)
    .map(([request, item]) => ({
      request,
      ...sentProgress(item, deliveries.get(request), events, live, waits),
      ...failureOf(item),
    }))
}

const unplacedStarts = (
  missing: ReadonlyArray<ThreadId>,
  sent: ReadonlyMap<ThreadId, ReadonlyMap<InputId, Sent>>,
) =>
  missing.flatMap((id) =>
    Array.from(sent.get(id) ?? [])
      .filter(([, { creates, closed }]) => creates && !closed?.targetRun)
      .map(([request, item]) => ({
        id,
        status: 'Unavailable',
        requests: [
          {
            request,
            status: item.closed?.status ?? undeliveredStatus(item.statusOnly),
            ...failureOf(item),
          },
        ],
      })),
  )

const inspect = Effect.fnUntraced(function* (
  database: string,
  authority: ThreadAuthority,
  coordination: Coordination,
  source: ThreadId,
  name: string,
  args: Schema.Json,
) {
  const { selected, missing, status, count } = yield* select(
    yield* coordination.directory(source),
    name,
    args,
  )

  if (!selected.length && !missing.length) {
    return JSON.stringify({ threads: [] })
  }

  const { progress, starts, unknown } = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const details = name === 'thread_status'
    const targets = [...selected.map(({ id }) => id), ...missing]
    const sent = details ? yield* sentRequests(sql, source, targets) : undefined
    const starts = unplacedStarts(missing, sent ?? new Map())
    const placed = yield* sql`SELECT 1 FROM threads WHERE ${sql.in('id', missing)} LIMIT 1`

    const found = yield* Stream.fromIterable(selected).pipe(
      Stream.mapEffect(
        Effect.fnUntraced(function* (entry) {
          const active = authority.isLive(entry.id)

          const directory = { sent: sent?.get(entry.id) }

          return { entry, ...(yield* readProgress(sql, entry, active, directory)) }
        }),
        { concurrency: 4 },
      ),
      Stream.filter(({ live }) => !status || live.status === status),
      Stream.take(count),
      Stream.runCollect,
    )

    const peers = yield* invitationPeers(
      sql,
      source,
      found.flatMap(({ entry, live }) => (live.waitingFor ? [entry.id] : [])),
    )

    const progress = found.map(({ entry, events, live, waits, hidden }) => {
      const privateNames = Map.groupBy(hidden, (name) => name)

      const waitingFor = live.waitingFor?.filter(
        (name) => privateNames.get(name)?.pop() === undefined,
      )

      const state = {
        status: live.status,
        ...(waitingFor?.length && !peers.has(entry.id) && { waitingFor }),
        ...(sent && { requests: requests(events, live, sent.get(entry.id) ?? new Map(), waits) }),
      }

      return [entry.id, { state, observed: entry.observed }] as const
    })

    return { progress, starts, unknown: placed.length > 0 || starts.length !== missing.length }
  }).pipe(Effect.provide(threadDatabaseReader(database)))

  const { selected: latest, missing: absent } = yield* select(
    yield* coordination.directory(source),
    name,
    args,
  )

  if (absent.length !== missing.length || absent.some((id) => !missing.includes(id))) {
    return yield* new DirectoryChanged()
  }

  if (unknown) {
    return yield* unavailable()
  }

  const byId = new Map(progress)

  const threads = latest.flatMap(({ id, location, pinned, title, group, readOnly }) => {
    const result = byId.get(id)

    if (!result) {
      return []
    }

    const { state, observed } = result

    return [
      {
        id,
        location,
        pinned,
        title,
        group,
        ...state,
        ...observed,
        canComplete:
          !readOnly && !pinned && observed.lifecycle === 'Active' && state.status === 'Idle',
        canReopen: !readOnly && observed.lifecycle === 'Completed',
      },
    ]
  })

  return JSON.stringify({ threads: [...threads, ...starts] })
})

export const makeCoordinationOperations = (
  database: string,
  authority: ThreadAuthority,
  organization: ThreadOrganization['Service'],
  archive: ThreadArchive['Service'],
  changes: ThreadChanges,
): ((source: ThreadId, name: string, args: Schema.Json) => Effect.Effect<string, ToolFailure>) => {
  const coordination = makeCoordination(database)
  const lifecycle = makeThreadLifecycle(database, authority)

  const organize = Effect.fnUntraced(function* (source: ThreadId, args: Schema.Json) {
    const input = yield* organizeInput(args)
    const { thread, action } = input

    yield* coordination.access(source, thread)

    if (action === 'archive') {
      yield* archive.archive(thread, { source })

      changes.publishArchive(thread)
    } else {
      if (action === 'complete' || action === 'reopen') {
        yield* lifecycle.change(
          {
            id: thread,
            sequence: input.sequence,
            revision: input.revision,
            change: { _tag: action === 'complete' ? 'Complete' : 'Reopen' },
          },
          { source },
        )
      } else if (action === 'rename') {
        if (!input.title) {
          return yield* unavailable()
        }

        yield* organization.rename(thread, input.title, source)
      } else {
        yield* organization.pin(thread, action === 'pin', source)
      }

      changes.publish(thread, 'Interactive')
    }

    return JSON.stringify({ thread, action })
  })

  return Effect.fnUntraced(
    function* (source: ThreadId, name: string, args: Schema.Json) {
      switch (name) {
        case 'threads':
        case 'thread_status':
          return yield* inspect(database, authority, coordination, source, name, args).pipe(
            Effect.retry({ times: 3, while: ({ _tag }) => _tag === 'DirectoryChanged' }),
          )
        case 'group_threads': {
          const affected = yield* coordination.manageGroup(source, yield* groupInput(args))

          changes.publishGroups()

          return JSON.stringify({
            group: affected[0]?.groupId,
            threads: affected.map(({ id }) => id),
          })
        }
        case 'organize_thread':
          return yield* organize(source, args)
        default:
          return yield* unavailable()
      }
    },
    Effect.mapError((error) => {
      if (error._tag === 'RoomLogKept') {
        return new ToolFailure({
          message:
            'This would delete the log of the room of the group. Only the user can do that. Nothing was changed.',
        })
      }

      return error._tag === 'ToolFailure' ? error : unavailable()
    }),
  )
}

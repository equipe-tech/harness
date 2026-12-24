import { BunFileSystem } from '@effect/platform-bun'
import {
  GroupThreads,
  ListThreads,
  OrganizeThread,
  ThreadStatus,
} from '@harness/agent-loop/coordination-tools'
import { inputRun } from '@harness/agent-loop/run-cancellation'
import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { requestOutcome } from '@harness/agent-loop/thread-requests'
import type { RequestOutcome, ThreadRequest } from '@harness/agent-loop/thread-requests'
import { projectThreadStatus } from '@harness/agent-loop/thread-status'
import { lifecycleEvent, workspaceWaitSequences } from '@harness/agent-loop/thread-store'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { makeThreadLifecycle } from '@harness/thread-runtime/thread-lifecycle'
import { threadRunProbe } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'

import { savedTables } from './saved-columns.ts'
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
        (input.lifecycle === undefined || entry.observed?.lifecycle === input.lifecycle) &&
        (input.group === undefined || (entry.group?.id ?? null) === input.group),
    )

    return {
      selected: input.status ? matches : matches.slice(0, count),
      status: input.status,
      count,
    }
  }

  const { threads } = yield* statusInput(args)
  const ids = new Set(threads)
  const selected = entries.filter((entry) => ids.has(entry.id))

  if (selected.length !== ids.size || ids.size > limit) {
    return yield* unavailable()
  }

  return { selected, status: undefined, count: limit }
})

const decodeEvents = Schema.decodeUnknownEffect(Schema.Array(EventRow))

const lifecycle = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, target: ThreadId) {
  const rows = yield* sql`
    SELECT sequence, recorded_at AS recordedAt, payload AS data
    FROM thread_events WHERE thread_id = ${target} AND ${lifecycleEvent(sql)}
    ORDER BY sequence
  `

  return (yield* decodeEvents(rows)).map(toEvent)
})

const progressEvents = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  target: ThreadId,
  waitIndex: boolean,
) {
  const tag = sql`json_extract(payload, '$._tag')`
  const waits = workspaceWaitSequences(sql, sql`${target}`, sql`0`, waitIndex)

  const rows = yield* sql`
    SELECT sequence, recorded_at AS recordedAt, payload AS data
    FROM thread_events WHERE thread_id = ${target} AND (
      ${lifecycleEvent(sql)} OR ${tag} = 'InputWithdrawn'
      OR (${tag} = 'InputQueued' AND json_extract(payload, '$.origin.kind') = 'Request'
        AND json_extract(payload, '$.origin.thread') = ${source})
    )
    UNION ALL
    SELECT sequence, recorded_at AS recordedAt, payload AS data
    FROM thread_events WHERE thread_id = ${target} AND sequence IN (${waits})
    ORDER BY sequence
  `

  return (yield* decodeEvents(rows)).map(toEvent)
})

type Sent = {
  readonly intent: ThreadRequest
  closed?: RequestOutcome['status']
}

const sentRequests = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  targets: ReadonlyArray<Entry>,
) {
  const sent = new Map<ThreadId, Map<InputId, Sent>>()
  const byRequest = new Map<InputId, Sent>()

  const rows = yield* sql`
    SELECT sequence, recorded_at AS recordedAt,
      json_set(json_remove(payload, '$.create', '$.title'), '$.text', '') AS data
    FROM thread_events WHERE thread_id = ${source}
      AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'ThreadRequested' END
      AND json_extract(payload, '$.target') IN ${sql.in(targets.map(({ id }) => id))}
    UNION ALL
    SELECT sequence, recorded_at AS recordedAt, json_remove(payload, '$.answer') AS data
    FROM thread_events WHERE thread_id = ${source} AND json_extract(payload, '$._tag') = 'ThreadRequestClosed'
    ORDER BY sequence
  `

  for (const row of yield* decodeEvents(rows)) {
    const event = toEvent(row)

    if (event._tag === 'ThreadRequested') {
      const item = { intent: event }

      sent.getOrInsertComputed(event.target, () => new Map()).set(event.request, item)

      byRequest.set(event.request, item)
    } else if (event._tag === 'ThreadRequestClosed') {
      const item = byRequest.get(event.request)

      if (item) {
        item.closed ??= event.status
      }
    }
  }

  return sent
})

type Progress = { readonly request: InputId; status: string }

const stop = (event: ThreadEvent) => {
  switch (event._tag) {
    case 'QuestionAnswered':
    case 'InputAccepted':
      return 'taken_over'
    case 'RunPaused':
      return 'paused'
    case 'RunCancelled':
      return 'cancelled'
    case 'RunEnded':
      return event.failure ? 'failed' : 'completed'
    default:
      return undefined
  }
}

const trackRun = (
  event: Extract<ThreadEvent, { readonly runId: RunId }>,
  incoming: ReadonlyMap<InputId, Progress>,
  runs: Map<RunId, Progress | undefined>,
  live: ReturnType<typeof projectThreadStatus>,
) => {
  const previous = runs.get(event.runId)
  const terminal = stop(event)

  if (previous && terminal) {
    previous.status = terminal

    runs.set(event.runId, undefined)
  }

  if (event._tag === 'InputAccepted') {
    const accepted = incoming.get(event.inputId)

    if (runs.has(event.runId)) {
      if (accepted) {
        accepted.status = 'taken_over'
      }

      return
    }

    if (accepted?.status === 'queued') {
      accepted.status = live.runId === event.runId ? live.status.toLowerCase() : 'unavailable'
    }

    runs.set(event.runId, accepted)
  }
}

const sentStatus = (
  { intent, closed }: Sent,
  input: InputId | undefined,
  events: ReadonlyArray<ThreadEvent>,
  live: ReturnType<typeof projectThreadStatus>,
) => {
  if (closed || input === undefined) {
    return closed ?? 'queued'
  }

  const outcome = requestOutcome({ ...intent, request: input }, events, false)

  if (outcome !== 'pending') {
    return outcome === 'waiting' ? outcome : outcome.status
  }

  return Option.match(inputRun(events, input), {
    onNone: () => 'queued',
    onSome: (runId) => (live.runId === runId ? live.status.toLowerCase() : 'unavailable'),
  })
}

const projectDeliveries = (
  events: ReadonlyArray<ThreadEvent>,
  live: ReturnType<typeof projectThreadStatus>,
  incoming: ReadonlyMap<InputId, Progress>,
) => {
  const runs = new Map<RunId, Progress | undefined>()

  for (const event of events) {
    if (event._tag === 'InputWithdrawn') {
      const queued = incoming.get(event.inputId)

      if (queued?.status === 'queued') {
        queued.status = 'cancelled'
      }
    } else if ('runId' in event) {
      trackRun(event, incoming, runs, live)
    }
  }
}

const requests = (
  events: ReadonlyArray<ThreadEvent>,
  live: ReturnType<typeof projectThreadStatus>,
  sent: ReadonlyMap<InputId, Sent>,
) => {
  const deliveries = new Map<InputId, InputId>()
  const unrecorded = new Map<InputId, Progress>()

  for (const event of events) {
    if (event._tag !== 'InputQueued' || !event.origin) {
      continue
    }

    const { request } = event.origin

    if (sent.has(request)) {
      deliveries.set(request, event.inputId)
    } else {
      unrecorded.set(event.inputId, { request, status: 'queued' })
    }
  }

  if (unrecorded.size) {
    projectDeliveries(events, live, unrecorded)
  }

  const outgoing = Array.from(sent)
    .slice(-limit)
    .map(([request, item]) => ({
      request,
      status: sentStatus(item, deliveries.get(request), events, live),
    }))

  return [...unrecorded.values(), ...outgoing].slice(-limit)
}

const readProgress = Effect.fnUntraced(function* <R>(
  sql: SqlClient.SqlClient,
  source: ThreadId,
  { id, readSequence }: Entry,
  active: Effect.Effect<boolean | null, never, R>,
  waitIndex: boolean,
  sent: ReadonlyMap<InputId, Sent> | undefined,
) {
  if (!sent) {
    const recent = yield* lifecycle(sql, id)
    const saved = projectThreadStatus(recent, readSequence, false)

    if (saved.runId === undefined || saved.status === 'Waiting') {
      return { status: saved.status }
    }
  }

  const before = yield* active
  const events = yield* progressEvents(sql, source, id, waitIndex)
  const live = projectThreadStatus(events, readSequence, before || (yield* active))

  return { status: live.status, ...(sent && { requests: requests(events, live, sent) }) }
})

const inspect = Effect.fnUntraced(function* (
  database: string,
  coordination: Coordination,
  source: ThreadId,
  name: string,
  args: Schema.Json,
) {
  const { selected, status, count } = yield* select(
    yield* coordination.directory(source),
    name,
    args,
  )

  if (!selected.length) {
    return JSON.stringify({ threads: [] })
  }

  const progress = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const tables = yield* savedTables(sql)
    const details = name === 'thread_status'
    const sent = details && tables.events ? yield* sentRequests(sql, source, selected) : undefined
    const probe = yield* threadRunProbe(database)

    return yield* Stream.fromIterable(selected).pipe(
      Stream.mapEffect(
        Effect.fnUntraced(function* (entry) {
          const active = probe
            ? probe(entry.id).pipe(Effect.orElseSucceed(() => null))
            : Effect.succeed(false)

          const state = tables.events
            ? yield* readProgress(
                sql,
                source,
                entry,
                active,
                tables.waitIndex,
                sent && (sent.get(entry.id) ?? new Map()),
              )
            : { status: 'Idle', ...(details && { requests: [] }) }

          return [entry.id, { state, observed: entry.observed }] as const
        }),
        { concurrency: 4 },
      ),
      Stream.filter(([, { state }]) => !status || state.status === status),
      Stream.take(count),
      Stream.runCollect,
    )
  }).pipe(Effect.provide([threadDatabaseReader(database), BunFileSystem.layer]))

  const { selected: latest } = yield* select(yield* coordination.directory(source), name, args)
  const byId = new Map(progress)

  const threads = latest.flatMap(({ id, location, pinned, title, group, readOnly, observed }) => {
    const result = byId.get(id)

    if (!result) {
      return []
    }

    const snapshot = observed && result.observed

    return [
      {
        id,
        location,
        pinned,
        title,
        group,
        ...result.state,
        ...(snapshot && {
          ...snapshot,
          canComplete:
            !readOnly &&
            !pinned &&
            snapshot.lifecycle === 'Active' &&
            result.state.status === 'Idle',
          canReopen: !readOnly && snapshot.lifecycle === 'Completed',
        }),
      },
    ]
  })

  return JSON.stringify({ threads })
})

export const makeCoordinationOperations = (
  database: string,
  organization: ThreadOrganization['Service'],
  archive: ThreadArchive['Service'],
  changes: ThreadChanges,
): ((source: ThreadId, name: string, args: Schema.Json) => Effect.Effect<string, ToolFailure>) => {
  const coordination = makeCoordination(database)
  const lifecycle = makeThreadLifecycle(database)

  const organize = Effect.fnUntraced(function* (source: ThreadId, args: Schema.Json) {
    const input = yield* organizeInput(args)
    const { thread, action } = input

    yield* coordination.authorizeOrganization(source, thread)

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

  return Effect.fnUntraced(function* (source: ThreadId, name: string, args: Schema.Json) {
    switch (name) {
      case 'threads':
      case 'thread_status':
        return yield* inspect(database, coordination, source, name, args)
      case 'group_threads': {
        const affected = yield* coordination.manageGroup(source, yield* groupInput(args))

        for (const { id } of affected) {
          changes.publish(id, 'Interactive')
        }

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
  }, Effect.mapError(unavailable))
}

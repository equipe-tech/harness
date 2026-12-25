import { clipExcerpt, outcomeStatus } from '@harness/agent-loop/event-text'
import { collectLog, readSavedLog } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import { MemoryError } from '@harness/contracts/memory'
import type { MemoryEvidence, MemorySource, SourceQuery } from '@harness/contracts/memory'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { exitedWithError } from '@harness/tools/command-exit'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

const pageSize = 12
const windowSize = 128

const decodeSource = Schema.decodeUnknownEffect(
  Schema.Struct({ revision: Schema.Natural, latest: Schema.Natural }),
)

const commandTools = new Set(['exec_command', 'background_command', 'write_stdin'])

type Finished = Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>

const callStatus = ({ outcome }: Finished, tool: string | null) =>
  tool !== null &&
  commandTools.has(tool) &&
  outcome._tag === 'Completed' &&
  exitedWithError(outcome.content)
    ? 'failed'
    : outcomeStatus(outcome)

const withoutOutput = (event: ThreadEvent): ThreadEvent =>
  event._tag === 'ToolCallFinished' && event.outcome._tag === 'Completed'
    ? { ...event, outcome: { _tag: 'Completed', content: '' } }
    : event

const missing = () => new MemoryError({ reason: 'MissingSource' })

const bounds = (latest: number, before?: number, sequence?: number) => {
  const through = sequence ?? Math.min(latest, (before ?? Number.MAX_SAFE_INTEGER) - 1)
  const from = sequence ?? Math.max(1, through - windowSize + 1)

  return { from, through }
}

type Range = ReturnType<typeof bounds>

const readRange = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  thread: ThreadId,
  range: Range,
) {
  const events = yield* readSavedLog(sql, thread, range).pipe(
    Effect.catchTag('ToolFailure', () => Effect.succeed(undefined)),
  )

  const records = events && collectLog(events.map(withoutOutput), range)?.records

  return records && { events, records }
})

const readableRange = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  thread: ThreadId,
  range: Range,
) {
  const { through } = range
  let { from } = range
  let page = yield* readRange(sql, thread, range)

  while (!page && from < through) {
    from = through - Math.floor((through - from) / 2)

    page = yield* readRange(sql, thread, { from, through })
  }

  return { from, ...(page ?? { events: [], records: [] }) }
})

export const sourcePage = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { project, thread, before, sequence }: SourceQuery,
) {
  const [source] = yield* sql`
    SELECT COALESCE(r.revision,0) AS revision, COALESCE((SELECT MAX(sequence) FROM thread_events WHERE thread_id=t.id),0) AS latest
    FROM threads t LEFT JOIN thread_history_revisions r ON r.thread_id=t.id
    LEFT JOIN projects p ON p.path=COALESCE(t.project,t.cwd)
    WHERE t.id=${thread} AND t.coordinator IS NULL AND t.archived_at IS NULL
      AND COALESCE(t.project,t.cwd)=${project} AND p.removed_at IS NULL`

  if (!source) {
    return yield* missing()
  }

  const { revision, latest } = yield* decodeSource(source)

  const { from, events, records } = yield* readableRange(
    sql,
    thread,
    bounds(latest, before, sequence),
  )

  const calls = new Map(
    events.flatMap((event) =>
      event._tag === 'ToolCallFinished' ? [[event.sequence, event] as const] : [],
    ),
  )

  const selected = records.slice(-pageSize).reverse()
  const prior = records.length > pageSize ? selected.at(-1)?.sequence : from

  return {
    events: selected.map((entry) => {
      const call = calls.get(entry.sequence)

      return {
        source: { thread, sequence: entry.sequence, revision },
        label: entry.label,
        excerpt: call
          ? `Call ${callStatus(call, entry.tool)}`
          : clipExcerpt(entry.text, sequence === undefined ? 280 : 2000).toWellFormed(),
      }
    }),
    ...(sequence === undefined && prior !== undefined && prior > 1 && { before: prior }),
  } satisfies MemoryEvidence
})

export const confirmEvidence = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: string,
  source: MemorySource,
) {
  const { events } = yield* sourcePage(sql, {
    project,
    thread: source.thread,
    sequence: source.sequence,
  })

  if (events[0]?.source.revision !== source.revision) {
    return yield* missing()
  }
})

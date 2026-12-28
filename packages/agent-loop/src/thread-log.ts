import { normalize } from 'node:path'

import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect } from 'effect'

import { callKey } from './cell-collection.ts'
import { clipExcerpt } from './event-text.ts'
import { evidenceSignals, signalBits } from './evidence-signals.ts'
import { recallSources, withText } from './recall-records.ts'
import type { RecallableEvent } from './recall-records.ts'
import { makeThreadLogIndex, logCharacterLimit } from './thread-log-index.ts'
import type { LogProjection } from './thread-log-index.ts'
import { ToolFailure } from './tool-registry.ts'
import type { FileOperations } from './tool-registry.ts'
import { userRecord } from './user-input-recall.ts'

type Source = 'user' | 'assistant' | 'tool'

type RecordText = RecallableEvent & { readonly recordedAt: number | null }

export type LogRecord = RecordText & {
  readonly source: Source
  readonly run: string | null
  readonly tool: string | null
  readonly files: ReturnType<FileOperations>
  readonly reference: number | null
  readonly written: string
}

export const logRecordLimit = 16_384

type LogBounds = {
  readonly from?: number
  readonly through?: number
  readonly relatedTo?: number
}

export type LogQuery = LogBounds & {
  readonly search?: string
  readonly source?: Source
  readonly limit?: number
  readonly tool?: string
  readonly file?: string
  readonly operation?: 'read' | 'change'
  readonly since?: number
  readonly until?: number
  readonly signal?: keyof typeof signalBits
}

export type SavedLogQuery = LogBounds & {
  readonly source?: Source
  readonly anchor?: Source
}

export type GrantedLogQuery<Query> = Query & { readonly grantedThrough?: number }

const recordSource = (event: ThreadEvent) => {
  switch (event._tag) {
    case 'InputQueued':
    case 'QuestionAnswered':
      return 'user'
    case 'ItemCompleted':
      return event.item._tag === 'AssistantText' ? 'assistant' : undefined
    case 'ToolCallFinished':
      return 'tool'
    default:
      return undefined
  }
}

const selectedSource = (event: ThreadEvent, query: LogQuery) => {
  const { from = 1, through = Number.MAX_SAFE_INTEGER } = query

  if (event.sequence < from || event.sequence > through) {
    return undefined
  }

  const source = recordSource(event)

  return query.source === undefined || query.source === source ? source : undefined
}

const logMetadata = (events: ReadonlyArray<ThreadEvent>, fileOperations?: FileOperations) => {
  const sources = recallSources(events)

  const accepted = new Map(
    events.flatMap((event) =>
      event._tag === 'InputAccepted' ? [[event.inputId, event] as const] : [],
    ),
  )

  const inputLink = (event: ThreadEvent) => {
    const input = event._tag === 'InputQueued' ? accepted.get(event.inputId) : undefined

    return {
      tool: null,
      run: 'runId' in event ? event.runId : (input?.runId ?? null),
      reference: input?.sequence ?? null,
      files: [],
    }
  }

  const link = (event: ThreadEvent) => {
    if (event._tag === 'ToolCallFinished') {
      const call = sources.calls.get(callKey(event.runId, event.toolCallId, event.nested?.cellId))

      if (call) {
        const files = fileOperations?.({ ...call, nested: event.nested !== undefined }) ?? []

        return { tool: call.name, run: event.runId, reference: call.sequence, files }
      }
    }

    return inputLink(event)
  }

  const record = (event: ThreadEvent, source: Source): LogRecord | undefined => {
    const value = source === 'user' ? userRecord(event, sources.accepted) : withText(event, sources)

    return (
      value && {
        ...value,
        source,
        recordedAt: event.recordedAt,
        written: event._tag === 'InputQueued' ? event.text : value.text,
        ...link(event),
      }
    )
  }

  return record
}

export const logOperation = (operation: NonNullable<LogQuery['operation']>) =>
  operation === 'read' ? 'Read' : 'Changed'

const matchesFiles = (record: LogRecord, { file, operation }: LogQuery) =>
  (!file && !operation) ||
  record.files.some(
    (entry) =>
      (!file || normalize(file) === entry.path) &&
      (!operation || logOperation(operation) === entry.operation),
  )

export const logSignals = (record: LogRecord) =>
  record.source === 'tool' ? 0 : evidenceSignals(record.written)

const timeMatches = ({ recordedAt }: LogRecord, { since, until }: LogQuery) =>
  (since === undefined || (recordedAt !== null && recordedAt >= since)) &&
  (until === undefined || (recordedAt !== null && recordedAt <= until))

const selected = (record: LogRecord, query: LogQuery) =>
  (!query.signal || Boolean(logSignals(record) & signalBits[query.signal])) &&
  timeMatches(record, query) &&
  (!query.tool || record.tool === query.tool) &&
  matchesFiles(record, query)

const related = (
  events: ReadonlyArray<ThreadEvent>,
  record: ReturnType<typeof logMetadata>,
  sequence: number,
) => {
  const event = events.find((entry) => entry.sequence === sequence)
  const source = event && recordSource(event)

  return event && source ? record(event, source)?.run : undefined
}

export const collectLog = (
  events: ReadonlyArray<ThreadEvent>,
  query: LogQuery,
  fileOperations?: FileOperations,
) => {
  const describe = logMetadata(events, fileOperations)
  const counts = { user: 0, assistant: 0, tool: 0 }
  const records: Array<LogRecord> = []
  const run = query.relatedTo === undefined ? undefined : related(events, describe, query.relatedTo)
  let characters = 0

  for (const event of events) {
    const source = selectedSource(event, query)
    const record = source && describe(event, source)

    if (
      !record ||
      !selected(record, query) ||
      (query.relatedTo !== undefined && record.run !== run)
    ) {
      continue
    }

    counts[record.source]++

    characters += record.text.length

    if (records.length >= logRecordLimit || characters > logCharacterLimit) {
      return undefined
    }

    records.push(record)
  }

  return { records, counts, characters }
}

const preview = (event: RecordText, excerpt = event.text) => ({
  sequence: event.sequence,
  label: event.label,
  recordedAt: event.recordedAt,
  text: clipExcerpt(excerpt, 400).toWellFormed(),
  ...((excerpt !== event.text || excerpt.length > 400) && { truncated: true }),
})

const fail = (message: string) => Effect.fail(new ToolFailure({ message }))

export const oversizedLog = () =>
  fail('Log exceeds the index budget. Narrow from, through or source.')

export const logWords = (search = '') => Array.from(new Set(search.match(/[\p{L}\p{N}\p{M}]+/gu)))

export const logExpression = ({ from = 1, through, since = 0, until, search }: LogQuery) => {
  if (through !== undefined && through < from) {
    return fail('Log through must be at least from.')
  }

  if (until !== undefined && until < since) {
    return fail('Log until must be at least since.')
  }

  if (search === undefined) {
    return Effect.succeed(undefined)
  }

  const words = logWords(search)

  if (words.length === 0 || words.length > 16) {
    return fail('Search for 1 to 16 words.')
  }

  return Effect.succeed(words.map((word) => `"${word}"`).join(' OR '))
}

export const makeLogSearch = Effect.map(makeThreadLogIndex, ({ search }) => {
  const rank = Effect.fnUntraced(function* (
    thread: ThreadId,
    projection: LogProjection,
    expression: string,
    limit: number,
    ranking?: { readonly order: ReadonlyArray<number>; readonly more: boolean },
  ) {
    const { counts, records } = projection

    const hits = yield* search(
      thread,
      records.map((record) => record.text),
      projection.characters,
      expression,
      limit + 1,
    )

    const matches = hits.slice(0, limit).flatMap(({ position, excerpt }) => {
      const record = records[position]

      return record ? [preview(record, excerpt)] : []
    })

    if (!ranking) {
      return { counts, events: matches, more: hits.length > limit }
    }

    const { order, more } = ranking

    return {
      counts,
      events: matches.sort(
        (left, right) => order.indexOf(left.sequence) - order.indexOf(right.sequence),
      ),
      more,
    }
  })

  const query = Effect.fnUntraced(function* (
    thread: ThreadId,
    events: ReadonlyArray<ThreadEvent>,
    query: LogQuery,
    fileOperations?: FileOperations,
  ) {
    const { limit = 5 } = query
    const expression = yield* logExpression(query)
    const projection = collectLog(events, query, fileOperations)

    if (!projection) {
      return yield* oversizedLog()
    }

    const { counts, records } = projection

    if (!expression) {
      return {
        counts,
        events: records
          .slice(-limit)
          .reverse()
          .map((entry) => preview(entry)),
        more: records.length > limit,
      }
    }

    return yield* rank(thread, projection, expression, limit)
  })

  return { query, rank }
})

export const makeThreadLog = Effect.map(makeLogSearch, (search) => search.query)

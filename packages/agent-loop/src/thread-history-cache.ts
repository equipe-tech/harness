import type { ThreadId } from '@harness/contracts/ids'
import { RecordedAt, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Clock, Effect, Predicate, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { followHistory } from './history-lineage.ts'
import { historyRevisionCoverage, missingHistoryRevisions } from './history-revisions.ts'
import { EventPayload, readSavedHistory, toEvent } from './saved-thread-history.ts'
import { isReaderAdmissionFailure } from './thread-store-error.ts'

export const retainedCharacters = 64 * 1024 * 1024
const idleMillis = 5 * 60 * 1000

const HistoryRow = Schema.Struct({
  sequence: ThreadSequence,
  recordedAt: RecordedAt,
  payload: Schema.NullOr(EventPayload),
})

const HistoryVersion = Schema.Struct({ revision: Schema.Natural, schema: Schema.Int })

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(HistoryRow))
const decodeVersion = Schema.decodeUnknownEffect(HistoryVersion)

type HistoryVersion = typeof HistoryVersion.Type

type CachedHistory = HistoryVersion & {
  readonly events: ReadonlyArray<ThreadEvent>
  readonly characters: number
  readonly usedAt: number
}

const charactersOf = (rows: ReadonlyArray<object>) =>
  rows.reduce(
    (total, row) =>
      total +
      (Predicate.hasProperty(row, 'payload') && Predicate.isString(row.payload)
        ? row.payload.length
        : 0),
    0,
  )

const extend = (cached: ReadonlyArray<ThreadEvent>, added: ReadonlyArray<ThreadEvent>) => {
  if (added.length === 0) {
    return cached
  }

  const events = [...cached, ...added]

  followHistory(cached, events)

  return events
}

const continues = (
  cached: CachedHistory | undefined,
  version: HistoryVersion | undefined,
): cached is CachedHistory =>
  cached !== undefined && version?.schema === cached.schema && version.revision === cached.revision

export const makeThreadHistoryCache = (sql: SqlClient.SqlClient) => {
  const saved = readSavedHistory(sql)
  const entries = new Map<ThreadId, CachedHistory>()
  let retained = 0
  let trustedSchema: number | undefined

  const discard = () => {
    entries.clear()

    retained = 0

    trustedSchema = undefined

    return undefined
  }

  const select = Effect.fnUntraced(function* (threadId: ThreadId, after: number) {
    const rows = yield* sql`
      SELECT sequence, recorded_at AS recordedAt,
        CASE WHEN sequence > ${after} THEN payload END AS payload,
        COALESCE(
          (SELECT revision FROM thread_history_revisions WHERE thread_id = ${threadId}), 0
        ) AS revision,
        (SELECT schema_version FROM pragma_schema_version) AS schema
      FROM thread_events WHERE thread_id = ${threadId} AND sequence >= ${after}
      ORDER BY sequence
    `

    const [head] = rows
    const decoded = yield* decodeRows(rows)

    return {
      version: head === undefined ? undefined : yield* decodeVersion(head),
      events: decoded.flatMap(({ sequence, recordedAt, payload }) =>
        payload === null ? [] : [toEvent({ sequence, recordedAt, payload })],
      ),
      characters: charactersOf(rows),
    }
  })

  const forget = (threadId: ThreadId) => {
    const entry = entries.get(threadId)

    if (entry !== undefined) {
      entries.delete(threadId)

      retained -= entry.characters
    }
  }

  const evict = (now: number) => {
    for (const [threadId, entry] of entries) {
      if (retained <= retainedCharacters && now - entry.usedAt < idleMillis) {
        return
      }

      forget(threadId)
    }
  }

  const remember = (threadId: ThreadId, entry: CachedHistory) => {
    forget(threadId)

    if (entry.characters <= retainedCharacters) {
      entries.set(threadId, entry)

      retained += entry.characters
    }

    evict(entry.usedAt)
  }

  const trusted = (schema: number) =>
    schema === trustedSchema
      ? Effect.succeed(true)
      : historyRevisionCoverage(sql).pipe(
          Effect.map((coverage) => {
            trustedSchema = coverage.ready ? coverage.schema : undefined

            return coverage.ready && coverage.schema === schema
          }),
          Effect.catchIf(isReaderAdmissionFailure, () => Effect.succeed(false)),
        )

  const reload = Effect.fnUntraced(function* (
    threadId: ThreadId,
    tail: Effect.Success<ReturnType<typeof select>>,
    usedAt: number,
  ) {
    const { version, events, characters } = tail

    followHistory(undefined, events)

    if (version !== undefined && (yield* trusted(version.schema))) {
      remember(threadId, { ...version, events, characters, usedAt })
    } else {
      forget(threadId)
    }

    return events
  })

  const read = Effect.fnUntraced(function* (threadId: ThreadId) {
    evict(yield* Clock.currentTimeMillis)

    const cached = entries.get(threadId)
    const after = cached?.events.at(-1)?.sequence ?? 0
    const tail = yield* select(threadId, after)
    const usedAt = yield* Clock.currentTimeMillis

    if (!continues(cached, tail.version)) {
      return yield* reload(threadId, after === 0 ? tail : yield* select(threadId, 0), usedAt)
    }

    const events = extend(cached.events, tail.events)

    remember(threadId, {
      ...cached,
      events,
      characters: cached.characters + tail.characters,
      usedAt,
    })

    return events
  })

  const peek = Effect.fnUntraced(function* (threadId: ThreadId) {
    evict(yield* Clock.currentTimeMillis)

    const cached = entries.get(threadId)

    if (cached === undefined) {
      return undefined
    }

    const tail = yield* select(threadId, cached.events.at(-1)?.sequence ?? 0)

    if (!continues(cached, tail.version)) {
      return undefined
    }

    return extend(cached.events, tail.events)
  })

  return {
    read: (threadId: ThreadId) =>
      read(threadId).pipe(
        Effect.catchIf(missingHistoryRevisions, () => {
          discard()

          return saved(threadId)
        }),
      ),
    peek: (threadId: ThreadId) =>
      peek(threadId).pipe(Effect.catchIf(missingHistoryRevisions, () => Effect.sync(discard))),
  }
}

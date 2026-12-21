import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Clock, Effect, Option, RcMap, Schema, Semaphore } from 'effect'
import type { SqlClient } from 'effect/sql'

import { followHistory } from './history-lineage.ts'
import {
  lastSequence,
  makeHistoryRetention,
  omitPrefix,
  payloadCharacters,
  restoreHistory,
} from './history-retention.ts'
import type { CachedHistory } from './history-retention.ts'
import { historyRevisionCoverage, missingHistoryRevisions } from './history-revisions.ts'
import { makeReaderAdmission, ReaderPriority, ThreadReadPolicy } from './reader-admission.ts'
import { reduceRunHistory, reopensArchive } from './run-history.ts'
import type { RunHistory } from './run-history.ts'
import { readHistoryRows, readSavedHistory } from './saved-thread-history.ts'
import type { SavedRow } from './saved-thread-history.ts'
import { isReaderAdmissionFailure } from './thread-store-error.ts'

export const retainedCharacters = 64 * 1024 * 1024

const HistoryVersion = Schema.Struct({ revision: Schema.Natural, schema: Schema.Int })
const decodeVersion = Schema.decodeUnknownEffect(HistoryVersion)

type HistoryVersion = typeof HistoryVersion.Type

type RunRead = { readonly inputId: InputId | undefined } | { readonly after: number }

const needsFullHistory = (archive: RunHistory['archive'], run: RunRead | undefined) =>
  archive !== undefined &&
  (run === undefined ||
    ('after' in run
      ? run.after < archive.cut.firstKept - 1
      : run.inputId !== undefined && archive.inputs.has(run.inputId)))

const appendSizes = (prior: Uint32Array, added: Uint32Array) => {
  if (added.length === 0) {
    return prior
  }

  const sizes = new Uint32Array(prior.length + added.length)

  sizes.set(prior)

  sizes.set(added, prior.length)

  return sizes
}

const extend = (cached: ReadonlyArray<ThreadEvent>, added: ReadonlyArray<ThreadEvent>) => {
  if (added.length === 0) {
    return cached
  }

  const events = cached.concat(added)

  followHistory(cached, events)

  return events
}

const completeEvents = ({ prefix, events }: CachedHistory) => {
  if (!prefix) {
    return events
  }

  const after = prefix.events.at(-1)?.sequence ?? 0
  const index = events.findIndex((event) => event.sequence > after)

  return index < 0 ? prefix.events : extend(prefix.events, events.slice(index))
}

const project = (entry: CachedHistory, keepPrefix: boolean) => {
  const history = reduceRunHistory(entry)

  if (history === entry) {
    return entry
  }

  const prefix =
    keepPrefix && (!entry.archive || entry.prefix)
      ? {
          events: completeEvents(entry),
          characters:
            (entry.prefix?.characters ?? 0) + payloadCharacters(entry) - payloadCharacters(history),
        }
      : undefined

  return { ...entry, ...history, prefix }
}

const continues = (cached: HistoryVersion, version: HistoryVersion | undefined) =>
  version?.schema === cached.schema && version.revision === cached.revision

export const makeThreadHistoryCache = (sql: SqlClient.SqlClient, capacity = retainedCharacters) =>
  Effect.map(RcMap.make({ lookup: (_id: ThreadId) => Semaphore.make(1) }), (loads) =>
    historyReader(sql, capacity, loads),
  )

const historyReader = (
  sql: SqlClient.SqlClient,
  capacity: number,
  loads: RcMap.RcMap<ThreadId, Semaphore.Semaphore>,
) => {
  const saved = readSavedHistory(sql)
  const admit = makeReaderAdmission(2)

  const fullRead = <A, E>(request: Effect.Effect<A, E>) =>
    Effect.flatMap(Effect.serviceOption(sql.transactionService), (transaction) =>
      Option.isSome(transaction) ? request : Effect.scoped(Effect.andThen(admit, request)),
    )

  const histories = makeHistoryRetention(capacity)
  let trustedSchema: number | undefined

  const discard = () => {
    histories.clear()

    trustedSchema = undefined

    return undefined
  }

  const select = Effect.fnUntraced(function* (threadId: ThreadId, after: number) {
    const rows = yield* sql<SavedRow>`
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

    return {
      version: head === undefined ? undefined : yield* decodeVersion(head),
      ...(yield* readHistoryRows(rows, after)),
    }
  })

  const remember = (
    threadId: ThreadId,
    entry: CachedHistory,
    run: RunRead | undefined,
    checkCut: boolean,
  ) => {
    histories.forget(threadId)

    const projected = checkCut ? project(entry, histories.fits(entry)) : entry
    const next = histories.fits(projected) ? projected : omitPrefix(projected)
    const full = needsFullHistory(next.archive, run)
    const events = full ? completeEvents(next.prefix ? next : entry) : next.events

    histories.retain(
      threadId,
      full && next.prefix ? { ...next, prefix: { ...next.prefix, events } } : next,
    )

    return events
  }

  const rememberComplete = (threadId: ThreadId, entry: CachedHistory, run: RunRead | undefined) => {
    const held = histories.get(threadId)

    if (
      held &&
      !held.prefix &&
      needsFullHistory(held.archive, run) &&
      continues(held, entry) &&
      lastSequence(held) === lastSequence(entry)
    ) {
      return histories.retainPrefix(threadId, held, entry)
    }

    followHistory(undefined, entry.events)

    return remember(threadId, entry, run, true)
  }

  const checkSchema = historyRevisionCoverage(sql).pipe(
    Effect.map((coverage) => (coverage.ready ? coverage.schema : undefined)),
    Effect.catchIf(isReaderAdmissionFailure, () => Effect.succeed(undefined)),
  )

  const reload = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: RunRead | undefined,
    observed?: number,
  ) {
    if (trustedSchema === undefined || (observed !== undefined && observed !== trustedSchema)) {
      trustedSchema = yield* checkSchema
    }

    const { version, events, characters, sizes } = yield* select(threadId, 0)

    if (version && version.schema === trustedSchema) {
      const usedAt = yield* Clock.currentTimeMillis

      return rememberComplete(threadId, { ...version, events, characters, sizes, usedAt }, run)
    }

    if (version) {
      trustedSchema = undefined
    }

    histories.forget(threadId)

    followHistory(undefined, events)

    return events
  })

  const read = Effect.fnUntraced(function* (threadId: ThreadId, run?: RunRead) {
    const held = histories.get(threadId)

    if (!held || (!held.prefix && needsFullHistory(held.archive, run))) {
      return yield* fullRead(reload(threadId, run))
    }

    const tail = yield* select(threadId, lastSequence(held))

    const cached =
      continues(held, tail.version) && !reopensArchive(held.archive, tail.events)
        ? restoreHistory(held)
        : undefined

    if (!cached) {
      return yield* fullRead(reload(threadId, run, tail.version?.schema))
    }

    const usedAt = yield* Clock.currentTimeMillis
    const events = extend(cached.events, tail.events)

    const current = {
      ...cached,
      events,
      characters: cached.characters + tail.characters,
      sizes: appendSizes(cached.sizes, tail.sizes),
      usedAt,
    }

    const checkCut = tail.events.some((event) => event._tag === 'HistoryCompacted')

    return !checkCut && histories.extendPacked(threadId, held, current)
      ? events
      : remember(threadId, current, run, checkCut)
  })

  const peek = Effect.fnUntraced(function* (threadId: ThreadId) {
    histories.expire(yield* Clock.currentTimeMillis)

    const cached = histories.peek(threadId) ?? histories.peekReserve(threadId)

    if (cached === undefined || (cached.archive && !cached.prefix)) {
      return undefined
    }

    const tail = yield* select(threadId, lastSequence(cached))

    if (!continues(cached, tail.version)) {
      return undefined
    }

    return extend(completeEvents(cached), tail.events)
  })

  const load = Effect.fnUntraced(function* (threadId: ThreadId, run?: RunRead) {
    histories.expire(yield* Clock.currentTimeMillis)

    const request = read(threadId, run).pipe(
      Effect.catchIf(missingHistoryRevisions, () => {
        discard()

        return fullRead(saved(threadId))
      }),
    )

    if (
      !run ||
      histories.get(threadId) ||
      (yield* ReaderPriority) !== 'Thread' ||
      (yield* ThreadReadPolicy)() === 'Command' ||
      Option.isSome(yield* Effect.serviceOption(sql.transactionService))
    ) {
      return yield* request
    }

    return yield* RcMap.get(loads, threadId).pipe(
      Effect.flatMap((permit) => permit.withPermit(request)),
      Effect.scoped,
    )
  })

  return {
    read: (threadId: ThreadId) => load(threadId),
    readForFollow: (threadId: ThreadId, after: number) => load(threadId, { after }),
    readForRun: (threadId: ThreadId, inputId?: InputId) => load(threadId, { inputId }),
    peek: (threadId: ThreadId) =>
      peek(threadId).pipe(Effect.catchIf(missingHistoryRevisions, () => Effect.sync(discard))),
  }
}

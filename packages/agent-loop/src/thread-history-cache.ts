import type { InputId, ThreadId } from '@harness/contracts/ids'
import { Clock, Effect, Option, RcMap, Schema, Semaphore } from 'effect'
import type { SqlClient } from 'effect/sql'

import { appendHistory, followHistory } from './history-lineage.ts'
import { completeEvents, projectHistory, reuseEvents, splitHistory } from './history-prefix.ts'
import {
  lastSequence,
  makeHistoryRetention,
  omitPrefix,
  restoreHistory,
} from './history-retention.ts'
import type { CachedHistory } from './history-retention.ts'
import { historyRevisionCoverage, missingHistoryRevisions } from './history-revisions.ts'
import { makeReaderAdmission, ReaderPriority, ThreadReadPolicy } from './reader-admission.ts'
import { makeRunCheckpoints, selectColdHistory } from './run-checkpoint.ts'
import { needsFullHistory, reopensArchive } from './run-history.ts'
import type { RunRead } from './run-history.ts'
import { readHistoryRows, readSavedHistory } from './saved-thread-history.ts'
import type { SavedRow } from './saved-thread-history.ts'
import { readEventSources } from './saved-thread-log.ts'
import { isReaderAdmissionFailure } from './thread-store-error.ts'

export const retainedCharacters = 64 * 1024 * 1024

const HistoryVersion = Schema.Struct({ revision: Schema.Natural, schema: Schema.Int })
const decodeVersion = Schema.decodeUnknownEffect(HistoryVersion)

type HistoryVersion = typeof HistoryVersion.Type

const appendSizes = (prior: Uint32Array, added: Uint32Array) => {
  if (added.length === 0) {
    return prior
  }

  const sizes = new Uint32Array(prior.length + added.length)

  sizes.set(prior)

  sizes.set(added, prior.length)

  return sizes
}

type DetailRead = 'Resident' | 'Once' | 'Watched'

const continues = (cached: HistoryVersion, version: HistoryVersion | undefined) =>
  version?.schema === cached.schema && version.revision === cached.revision

export const makeThreadHistoryCache = (sql: SqlClient.SqlClient, capacity = retainedCharacters) =>
  Effect.flatMap(RcMap.make({ lookup: (_id: ThreadId) => Semaphore.make(1) }), (loads) =>
    historyReader(sql, capacity, loads),
  )

const historyReader = (
  sql: SqlClient.SqlClient,
  capacity: number,
  loads: RcMap.RcMap<ThreadId, Semaphore.Semaphore>,
) => {
  const saved = readSavedHistory(sql)
  const admit = makeReaderAdmission(2)
  const admitDetail = makeReaderAdmission(2)

  const fullRead = <A, E>(request: Effect.Effect<A, E>) =>
    Effect.flatMap(Effect.serviceOption(sql.transactionService), (transaction) =>
      Option.isSome(transaction) ? request : Effect.scoped(Effect.andThen(admit, request)),
    )

  const histories = makeHistoryRetention(capacity)
  const checkpoints = makeRunCheckpoints(sql, histories.textAllowance)
  let trustedSchema: number | undefined

  const discard = () => {
    histories.clear()

    trustedSchema = undefined

    return undefined
  }

  const select = Effect.fnUntraced(function* (threadId: ThreadId, after: number, retain = true) {
    const rows = yield* sql<SavedRow>`
      SELECT sequence, recorded_at AS recordedAt,
        CASE WHEN sequence > ${after} THEN payload END AS payload,
        CASE WHEN sequence > ${after} THEN output_zstd END AS output_zstd,
        COALESCE(
          (SELECT revision FROM thread_history_revisions WHERE thread_id = ${threadId}), 0
        ) AS revision,
        (SELECT schema_version FROM pragma_schema_version) AS schema
      FROM thread_events WHERE thread_id = ${threadId} AND sequence >= ${after}
      ORDER BY sequence
    `

    return yield* decodeRows(rows, after, retain)
  })

  const decodeRows = Effect.fnUntraced(function* (
    rows: ReadonlyArray<SavedRow>,
    after: number,
    retain = true,
  ) {
    const [head] = rows

    return {
      version: head === undefined ? undefined : yield* decodeVersion(head),
      ...(yield* readHistoryRows(rows, after, retain ? histories.textAllowance(rows) : Infinity)),
    }
  })

  const remember = (
    threadId: ThreadId,
    entry: CachedHistory,
    run: RunRead | undefined,
    checkCut: boolean,
  ) => {
    histories.forget(threadId)

    const projected = checkCut ? projectHistory(entry, histories.fits(entry)) : entry
    const full = needsFullHistory(projected.archive, run)

    if (full) {
      histories.readers.read(threadId, entry.usedAt)
    }

    const next =
      histories.readers.has(threadId) && histories.fits(projected)
        ? projected
        : omitPrefix(projected)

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

  const ensureCoverage = Effect.fnUntraced(function* (observed?: number) {
    if (trustedSchema === undefined || (observed !== undefined && observed !== trustedSchema)) {
      trustedSchema = yield* checkSchema
    }
  })

  const reloadRows = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: RunRead | undefined,
    schema: number | undefined,
  ) {
    if (!run || schema === undefined || histories.get(threadId)) {
      return yield* select(threadId, 0)
    }

    const rows = yield* selectColdHistory(sql, threadId)
    const [head] = rows

    if (head?.sequence !== 0) {
      return yield* decodeRows(rows, 0)
    }

    const restored = yield* checkpoints.read(threadId, schema, run, head)

    return restored ?? (yield* select(threadId, 0))
  })

  const reload = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: RunRead | undefined,
    observed?: number,
  ) {
    yield* ensureCoverage(observed)

    const saved = yield* reloadRows(threadId, run, trustedSchema)

    if ('archive' in saved) {
      const usedAt = yield* Clock.currentTimeMillis

      return remember(threadId, { ...saved, usedAt }, run, true)
    }

    const { version, ...history } = saved

    if (version && version.schema === trustedSchema) {
      const usedAt = yield* Clock.currentTimeMillis

      return rememberComplete(threadId, { ...version, ...history, usedAt }, run)
    }

    if (version) {
      trustedSchema = undefined
    }

    histories.forget(threadId)

    followHistory(undefined, history.events)

    return history.events
  })

  const reuseHeld = (
    held: (HistoryVersion & Pick<CachedHistory, 'events'>) | undefined,
    { version, events }: Effect.Success<ReturnType<typeof select>>,
  ) => (held && continues(held, version) ? reuseEvents(held.events, events) : events)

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
    const events = appendHistory(cached.events, reuseHeld(histories.detail(threadId), tail))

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

  const load = Effect.fnUntraced(function* (threadId: ThreadId, run?: RunRead) {
    const now = yield* Clock.currentTimeMillis

    if (needsFullHistory(histories.get(threadId)?.archive, run) || !run) {
      histories.readers.read(threadId, now)
    }

    histories.expire(now)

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

  const attachDetail = (
    threadId: ThreadId,
    complete: Pick<CachedHistory, 'revision' | 'schema' | 'events' | 'sizes' | 'usedAt'>,
  ) => {
    const active = histories.peek(threadId)

    const split =
      active?.archive && !active.prefix && continues(active, complete)
        ? splitHistory(complete, lastSequence(active))
        : undefined

    const events = split && histories.attachPrefix(threadId, split.before, complete.usedAt)

    return events
      ? { events: appendHistory(events, split.after), held: split.after.length === 0 }
      : { events: complete.events, held: false }
  }

  const reloadDetail = Effect.fnUntraced(function* (
    threadId: ThreadId,
    kind: DetailRead,
    observed?: number,
  ) {
    yield* ensureCoverage(observed)

    if (trustedSchema === undefined) {
      return
    }

    const loaded = yield* admitDetail.pipe(
      Effect.matchEffect({
        onFailure: (error) =>
          isReaderAdmissionFailure(error) ? Effect.succeed(undefined) : Effect.fail(error),
        onSuccess: () => select(threadId, 0),
      }),
      Effect.scoped,
    )

    if (!loaded) {
      return
    }

    const { version, events, sizes, characters } = loaded

    if (!version) {
      return events
    }

    if (version.schema !== trustedSchema) {
      trustedSchema = undefined

      return events
    }

    const usedAt = yield* Clock.currentTimeMillis
    const detail = attachDetail(threadId, { ...version, events, sizes, usedAt })

    if (kind === 'Watched' && !detail.held) {
      histories.retainDetail(threadId, { ...version, events: detail.events, characters, usedAt })
    }

    return detail.events
  })

  const detailBase = (threadId: ThreadId, watched: boolean) => {
    const cached = histories.peek(threadId) ?? histories.peekReserve(threadId)
    const detail = watched ? histories.detail(threadId) : undefined

    if (
      !cached ||
      (cached.archive && !cached.prefix) ||
      (detail && lastSequence(cached) < lastSequence(detail))
    ) {
      return detail
    }

    return {
      revision: cached.revision,
      schema: cached.schema,
      events: completeEvents(cached),
      characters: cached.characters + (cached.prefix?.characters ?? 0),
    }
  }

  const extendDetail = (
    threadId: ThreadId,
    base: NonNullable<ReturnType<typeof detailBase>>,
    latest: Pick<CachedHistory, 'events' | 'characters'>,
    usedAt: number,
  ) => {
    if (base === histories.detail(threadId) || latest.events !== base.events) {
      const { revision, schema } = base

      histories.retainDetail(threadId, { revision, schema, ...latest, usedAt })
    }
  }

  const peek = Effect.fnUntraced(function* (threadId: ThreadId, kind: DetailRead) {
    const now = yield* Clock.currentTimeMillis
    const watched = kind === 'Watched'

    if (kind !== 'Resident') {
      histories.readers.read(threadId, now)
    }

    histories.expire(now)

    const base = detailBase(threadId, watched)

    if (!base) {
      return watched || (kind === 'Once' && histories.peek(threadId))
        ? yield* reloadDetail(threadId, kind)
        : undefined
    }

    const tail = yield* select(threadId, lastSequence(base), watched)

    if (!continues(base, tail.version)) {
      if (!watched) {
        return
      }

      histories.releaseDetail(threadId)

      return yield* reloadDetail(threadId, kind, tail.version?.schema)
    }

    const events = appendHistory(base.events, reuseHeld(histories.peek(threadId), tail))

    if (watched) {
      extendDetail(threadId, base, { events, characters: base.characters + tail.characters }, now)
    }

    return events
  })

  const watchers = RcMap.make({
    lookup: (id: ThreadId) =>
      Effect.acquireRelease(
        Effect.tap(Semaphore.make(1), () => Effect.sync(() => histories.readers.watch(id))),
        () =>
          Effect.sync(() => {
            histories.readers.unwatch(id)

            histories.releaseDetail(id)
          }),
      ),
  })

  return Effect.map(watchers, (watching) => {
    const detail = Effect.fnUntraced(function* (id: ThreadId) {
      if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
        return yield* peek(id, 'Resident')
      }

      return yield* RcMap.getOption(watching, id).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => peek(id, 'Once'),
            onSome: (permit) => permit.withPermit(peek(id, 'Watched')),
          }),
        ),
        Effect.scoped,
      )
    })

    return {
      watch: (id: ThreadId) => Effect.asVoid(RcMap.get(watching, id)),
      detail: (id: ThreadId) =>
        detail(id).pipe(Effect.catchIf(missingHistoryRevisions, () => Effect.sync(discard))),
      startCheckpointWriter: (writer: SqlClient.SqlClient) =>
        checkpoints.startWriter(writer, histories.peek),
      checkpoint: (writer: SqlClient.SqlClient, id: ThreadId) =>
        checkpoints.write(writer, id, histories.peek(id)),
      read: (threadId: ThreadId) => load(threadId),
      readForSequence: Effect.fnUntraced(function* (threadId: ThreadId, sequence: number) {
        histories.expire(yield* Clock.currentTimeMillis)

        return yield* readEventSources(sql, threadId, sequence, histories.peek(threadId)).pipe(
          Effect.catchIf(missingHistoryRevisions, () => Effect.sync(discard)),
        )
      }),
      readForFollow: (threadId: ThreadId, after: number) => load(threadId, { after }),
      readForRun: (threadId: ThreadId, inputId?: InputId) => load(threadId, { inputId }),
      peek: (threadId: ThreadId) =>
        peek(threadId, 'Resident').pipe(
          Effect.catchIf(missingHistoryRevisions, () => Effect.sync(discard)),
        ),
    }
  })
}
